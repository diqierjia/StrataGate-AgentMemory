import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrataGate, estimateTokens, dreamingEventContent, dreamingEventContentVersion, dreamingTopicVersion, memoryTopicEventFingerprint, eventDuplicateFingerprint,
  DREAMING_BATCH_WRITE_LIMIT, DREAMING_IDLE_TIME, type DreamingRun } from '@diqier/stratagate'
import { memoryTopicSectionNavigation } from '../src/topics.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { dreamingPayload, dreamingTool } from '../src/dreaming.js'
import { discoverDreaming } from '../packages/core/src/dreaming-v2.js'
import { DailyLetters } from '../src/letters.js'
import type { DshModelBridge } from '../src/llm.js'
import { handleAdminRequest } from '../src/web.js'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { DshDreamingSessions } from '../src/dreaming-session.js'
import * as JsonlPersistenceModule from '@deepseek-ai/dsh-session-persistence-jsonl'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import * as StrataGatePlugin from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
// DSH 0.2.1 exposes the plugin as named exports; earlier hosts use a default class.
const JsonlPersistence = (JsonlPersistenceModule as any).default ?? JsonlPersistenceModule
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })
async function fixture(count = 2, userMessage = '用户明确要求保留来源，优化目录。', namespace: string | ((directory: string) => string) = 'dreaming-test', now?: () => Date) {
  const directory = await mkdtemp(join(tmpdir(), 'stratagate-dreaming-'))
  const database = join(directory, 'memory.sqlite')
  const options = { database, namespace: typeof namespace === 'function' ? namespace(directory) : namespace, blockTurnSize: 1, disableElementProjection: true, ...(now ? { now } : {}),
    summarizer: async () => ({ l0Title: '项目', l0Tags: [], l1Summary: '项目资料', l2Keypoints: [], shouldExtract: false }) }
  const memory = await StrataGate.open(options)
  const opened = [memory]
  cleanups.push(async () => {
    await Promise.all(opened.map(item => item.close()))
    if (!resolve(directory).startsWith(resolve(tmpdir()) + '\\') && !resolve(directory).startsWith(resolve(tmpdir()) + '/')) throw new Error('Unsafe fixture cleanup')
    await rm(directory, { recursive: true, force: true })
  })
  await memory.appendTurn({ user: userMessage, assistant: '记录。' })
  const block = memory.listBlocks()[0]!
  const events = []
  for (let i = 0; i < count; i++) events.push(await memory.addEvent({ title: `项目事件 ${i}`, summary: `用户第 ${i} 次明确要求目录保留来源。`,
    sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] }))
  let topicId = ''
  for (;;) {
    const job = await memory.claimNextTopicProjection()
    if (!job) break
    const ids = job.events.map(event => event.id)
    const result = await memory.completeTopicProjection(job.jobId, { topics: [{ ...(topicId ? { topicId } : {}), title: '项目', description: '项目资料',
      sourceEventIds: ids, sections: [{ title: '开发', sourceEventIds: ids }], overview: [] }] })
    topicId = result.topicIds[0]!
  }
  return { memory, database, directory, namespace: options.namespace, block, events, topicId,
    reopen: async () => { const next = await StrataGate.open(options); opened.push(next); return next } }
}
const claim = (run: DreamingRun) => ({ id: run.id, owner: run.owner, epoch: run.epoch })

describe('Dreaming trace regressions: completion and overview maintenance', () => {
  it('persists the pause reason and clears it on resume and termination', async () => {
    const f = await fixture(1)
    const started = await f.memory.startMemoryDreaming('owner', 'automatic', {})
    expect(started).toBeTruthy()
    const paused = await f.memory.dreaming({ kind: 'suspend', ...claim(started!), reason: '今日已达上限', pauseReason: 'budget' })
    expect(paused).toMatchObject({ status: 'paused', pauseReason: 'budget' })
    const resumed = await f.memory.dreaming({ kind: 'resume', id: paused.id, owner: 'owner' })
    expect(resumed.status).toBe('running')
    expect(resumed.pauseReason).toBeUndefined()
    await f.memory.dreaming({ kind: 'pause', id: resumed.id })
    const stopped = await f.memory.dreaming({ kind: 'terminate', id: resumed.id })
    expect(stopped.pauseReason).toBeUndefined()
  })
  it('lets a final native summary finish after heartbeat ticks without renewing the completed claim', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('No live model calls') })
    let requests = 0, finalStarted = false, cancelled = false, release!: () => void
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (++requests === 1) { yield* nativeCall('dreaming_finish', {}); return }
      yield { type: 'text-delta', index: 0, text: '开始总结。' }
      await new Promise<void>(resolve => {
        release = resolve; finalStarted = true
        options.signal.addEventListener('abort', () => { cancelled = true; resolve() }, { once: true })
      })
      yield { type: 'text-delta', index: 0, text: '总结完整结束。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await runtime.adminDreamingControl(f.namespace, 'start')
      await vi.waitFor(() => expect(finalStarted).toBe(true))
      const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
      expect(status).toMatchObject({ status: 'completed', completed: 1 })
      const finished = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
      await vi.advanceTimersByTimeAsync(60_000)
      expect(cancelled).toBe(false)
      expect((await f.reopen()).exportSnapshot().memoryTopicState!.dreaming).toEqual(finished)
      release()
      const agent = ctx.agents.get(status.sessionId)!
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(JSON.stringify(agent.session.deriveMessages())).toContain('总结完整结束。')
      expect(JSON.stringify(events.find(event => event.type === 'turn/end'))).not.toContain('aborted')
      expect(events.some(event => event.type === 'turn/end')).toBe(true)
      expect(requests).toBe(2)
    } finally { release?.(); vi.useRealTimers() }
  })

  it('accepts only the same completed heartbeat, leaving timestamps and lease untouched', async () => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'owner' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    expect(await f.memory.dreaming({ kind: 'heartbeat', ...claim(run) })).toEqual(run)
    expect(run.leaseUntil).toBeNull()
    await expect(f.memory.dreaming({ kind: 'heartbeat', ...claim(run), owner: 'foreign' })).rejects.toThrow('claim changed')
    await expect(f.memory.dreaming({ kind: 'heartbeat', ...claim(run), epoch: run.epoch + 1 })).rejects.toThrow('claim changed')
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '迟到写入' }] })).rejects.toThrow('claim changed')
    await f.memory.dreaming({ kind: 'start', owner: 'new-owner' })
    await expect(f.memory.dreaming({ kind: 'heartbeat', ...claim(run) })).rejects.toThrow('Unknown Dreaming run')
  })

  it('relocates overview prose with Event membership atomically without duplicates or cross-index workarounds', async () => {
    const f = await fixture(3)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const facts = f.events.map((event, index) => ({ kind: 'history' as const, text: `独有事实 ${index}`, sourceEventIds: [event.id] }))
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'move-events', eventIds: [f.events[2]!.id], title: '无关小节' },
      { kind: 'set-overview', title: '开发', entries: facts.slice(0, 2) },
      { kind: 'set-overview', title: '无关小节', entries: [facts[2]!] },
    ] })
    const untouched = structuredClone(f.memory.getMemoryTopic(f.topicId)!.overview.find(part => part.title === '无关小节'))
    const beforeEvents = structuredClone(f.memory.listAllEvents())
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'move-events', eventIds: [f.events[1]!.id], title: '新分类' },
      { kind: 'rewrite-overview', titles: ['开发', '新分类'], entries: [
        { ...facts[0]!, title: '开发' }, { ...facts[1]!, title: '新分类' },
      ] },
    ] })
    const reopened = await f.reopen()
    expect(reopened.getMemoryTopic(f.topicId)!.overview).toHaveLength(3)
    expect(reopened.getMemoryTopic(f.topicId)!.overview).toEqual(expect.arrayContaining([
      untouched, { ...facts[0]!, title: '开发' }, { ...facts[1]!, title: '新分类' },
    ]))
    expect(reopened.getMemoryTopic(f.topicId)!.sections!.find(section => section.title === '新分类')!.sourceEventIds).toEqual([f.events[1]!.id])
    expect(reopened.listAllEvents()).toEqual(beforeEvents)
    expect(run.changedBatches).toBe(2)
  })

  it('merges into an existing destination while preserving its content and leaving no source duplicate', async () => {
    const f = await fixture(2)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'move-events', eventIds: [f.events[1]!.id], title: '目标' },
      { kind: 'set-overview', title: '开发', entries: [{ kind: 'history', text: '来源事实', sourceEventIds: [f.events[0]!.id] }] },
      { kind: 'set-overview', title: '目标', entries: [{ kind: 'history', text: '目标原有事实', sourceEventIds: [f.events[1]!.id] }] },
    ] })
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rewrite-overview', titles: ['开发', '目标'], entries: [
      { kind: 'history', title: '目标', text: '来源事实；目标原有事实。', sourceEventIds: f.events.map(event => event.id) },
    ] }] })
    const topic = (await f.reopen()).getMemoryTopic(f.topicId)!
    expect(topic.overview).toEqual([{ kind: 'history', title: '目标', text: '来源事实；目标原有事实。', sourceEventIds: f.events.map(event => event.id) }])
    // Overview routing and Event membership are deliberately independent.
    expect(topic.sections!.find(section => section.title === '开发')!.sourceEventIds).toEqual([f.events[0]!.id])
  })

  it.each(['move-only', 'move-first', 'rewrite-first'] as const)('removes an emptied section after the atomic edit (%s)', async (mode) => {
    const f = await fixture(2)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const [remaining, moving] = f.events
    const entry = { kind: 'history' as const, text: '可追溯的历史事实', sourceEventIds: [moving!.id] }
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'move-events', eventIds: [remaining!.id], title: '目标' },
      { kind: 'set-overview', title: '开发', entries: [entry] },
    ] })
    const move = { kind: 'move-events' as const, eventIds: [moving!.id], title: '目标' }
    const rewrite = { kind: 'rewrite-overview' as const, titles: ['开发', '目标'], entries: [{ ...entry, title: '目标' }] }
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations:
      mode === 'move-only' ? [move] : mode === 'move-first' ? [move, rewrite] : [rewrite, move] })
    const reopened = await f.reopen()
    expect(reopened.exportSnapshot().memoryTopicState!.topics.find(topic => topic.id === f.topicId)).toMatchObject({
      sections: [{ title: '目标', sourceEventIds: [remaining!.id, moving!.id] }],
      overview: mode === 'move-only' ? [] : rewrite.entries,
    })
    expect(reopened.listAllEvents()).toEqual(f.memory.listAllEvents())
  })

  it('counts valid directory pages when a stored legacy section has no Events', async () => {
    const f = await fixture(1)
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const snapshot = f.memory.exportSnapshot()
    const topic = snapshot.memoryTopicState!.topics.find(item => item.id === f.topicId)!
    const overview = { kind: 'history' as const, title: '开发', text: '保留有事件的小节', sourceEventIds: [f.events[0]!.id] }
    topic.sections!.push({ title: '空小节', sourceEventIds: [] })
    topic.overview = [{ ...overview, title: '空小节' }, overview]
    const storage = new SqliteStorage({ filename: f.database })
    try { await storage.save(f.namespace, snapshot, f.memory.storageRevision) } finally { storage.close() }
    await f.memory.reloadFromStorage()

    let run = await f.memory.dreaming({ kind: 'start', owner: 'legacy-directory-reader' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const action = { tool: 'memory_expand_topic', args: { id: f.topicId } }
    const { result } = await dreamingTool(f.memory, run, action)
    expect(result).toMatchObject({ sections: { total: 1 }, overview: { total: 1, items: [overview] } })
    run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result }, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(0)
    for (const field of ['sections', 'overview']) {
      expect(run.directoryReads?.[JSON.stringify([f.topicId, field])]?.indices).toEqual([0])
    }
  })

  it('leaves unselected legacy overview entries byte-for-byte intact', async () => {
    const f = await fixture(2)
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const snapshot = f.memory.exportSnapshot()
    const topic = snapshot.memoryTopicState!.topics.find(item => item.id === f.topicId)!
    topic.sections = [{ title: '开发', sourceEventIds: [f.events[0]!.id] }, { title: '旧资料', sourceEventIds: [f.events[1]!.id] }]
    const legacy = { kind: 'history' as const, title: '旧资料', text: '与本次整理无关的遗留段落', sourceEventIds: [f.events[1]!.id] }
    topic.overview = [legacy, structuredClone(legacy)]
    const storage = new SqliteStorage({ filename: f.database })
    try { await storage.save(f.namespace, snapshot, f.memory.storageRevision) } finally { storage.close() }
    await f.memory.reloadFromStorage()
    const before = JSON.stringify(f.memory.getMemoryTopic(f.topicId)!.overview)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rewrite-overview', titles: ['开发'], entries: [
      { kind: 'history', title: '开发', text: '本次有证据的新概要', sourceEventIds: [f.events[0]!.id] },
    ] }] })
    const unrelated = (await f.reopen()).getMemoryTopic(f.topicId)!.overview.filter(part => part.title === '旧资料')
    expect(JSON.stringify(unrelated)).toBe(before)
    expect(unrelated).toHaveLength(2)
  })

  it('rejects duplicate appends without reordering interleaved overview entries into fake progress', async () => {
    const f = await fixture(2)
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const snapshot = f.memory.exportSnapshot()
    const topic = snapshot.memoryTopicState!.topics.find(item => item.id === f.topicId)!
    topic.sections = [{ title: '开发', sourceEventIds: [f.events[0]!.id] }, { title: '其他', sourceEventIds: [f.events[1]!.id] }]
    const entry = { kind: 'history' as const, title: '开发', text: '开发事实一', sourceEventIds: [f.events[0]!.id] }
    topic.overview = [entry, { kind: 'history', title: '其他', text: '其他事实', sourceEventIds: [f.events[1]!.id] }, { ...entry, text: '开发事实二' }]
    const storage = new SqliteStorage({ filename: f.database })
    try { await storage.save(f.namespace, snapshot, f.memory.storageRevision) } finally { storage.close() }
    await f.memory.reloadFromStorage()
    const before = structuredClone(f.memory.getMemoryTopic(f.topicId))
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'append-overview', title: '开发', entries: [entry] }] })).rejects.toThrow('unchanged or previous state')
    expect((await f.reopen()).getMemoryTopic(f.topicId)).toEqual(before)
  })

  it('consolidates obsolete prose and repeated corrections into one sourced entry through native tools', async () => {
    const f = await fixture(3)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'set-overview', title: '开发', entries: [
      { kind: 'open-question', text: '当前状态待确认。', sourceEventIds: [f.events[0]!.id] },
      { kind: 'change', text: '补充：后续已确认。', sourceEventIds: [f.events[1]!.id] },
    ] }] })
    await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: 'fixture' })
    const runtime = runtimeFor(f.database, async () => { throw new Error('No legacy model') })
    let requests = 0
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (++requests === 1) {
        expect(JSON.stringify(options.tools)).toContain('rewrite-overview')
        expect(JSON.stringify(options.messages)).toContain('do not keep an obsolete claim as a current fact')
        yield* nativeCall('dreaming_directory', { operations: [{ kind: 'rewrite-overview', titles: ['开发'], entries: [
          { kind: 'change', title: '开发', text: '早期未确认，后续已明确；原先的待确认说法已过时。', sourceEventIds: f.events.map(event => event.id) },
        ] }] })
      } else if (requests === 2) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '已合并更正。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'resume', run.id)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', changedBatches: 2 } }))
    const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await ctx.agents.get(status.sessionId)!.whenIdle()
    const overview = (await f.reopen()).getMemoryTopic(f.topicId)!.overview
    expect(overview).toHaveLength(1)
    expect(overview[0]).toMatchObject({ text: '早期未确认，后续已明确；原先的待确认说法已过时。', sourceEventIds: f.events.map(event => event.id) })
  })

  it.each(['source', 'destination'] as const)('rejects losing %s citations and rolls back every operation', async missing => {
    const f = await fixture(2)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'move-events', eventIds: [f.events[1]!.id], title: '目标' },
      { kind: 'set-overview', title: '开发', entries: [{ kind: 'history', text: '来源内容', sourceEventIds: [f.events[0]!.id] }] },
      { kind: 'set-overview', title: '目标', entries: [{ kind: 'history', text: '目标原有内容', sourceEventIds: [f.events[1]!.id] }] },
    ] })
    const before = structuredClone(f.memory.getMemoryTopic(f.topicId))
    const missingId = f.events[missing === 'source' ? 0 : 1]!.id
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'rename-chapter', title: '不应保存' },
      { kind: 'rewrite-overview', titles: ['开发', '目标'], entries: [
        { kind: 'history', title: '目标', text: '不完整替换', sourceEventIds: f.events.filter(event => event.id !== missingId).map(event => event.id) },
      ] },
    ] })).rejects.toThrow(`overview-source-reference-missing: preserve existing overview evidence for Event ${JSON.stringify(missingId)}`)
    expect(f.memory.getMemoryTopic(f.topicId)).toEqual(before)
    expect((await f.reopen()).getMemoryTopic(f.topicId)).toEqual(before)
  })

  it('identifies unread, foreign and unavailable sources precisely; retrieval repairs only unread citations', async () => {
    const f = await fixture(25)
    const foreign = await f.memory.addEvent({ title: '别章事实', summary: '不属于当前章节', sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id] })
    const job = (await f.memory.claimNextTopicProjection())!
    await f.memory.completeTopicProjection(job.jobId, { topics: [{ title: '另一个章节', description: '其他主题', sourceEventIds: [foreign.id], sections: [{ title: '其他', sourceEventIds: [foreign.id] }], overview: [] }] })
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const unread = f.events.find(event => !run.units[0]!.eventIds.includes(event.id))!
    const write = (ids: string[]) => f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'set-overview', title: '开发', entries: [{ kind: 'history', text: '有来源事实', sourceEventIds: ids }] }] })
    await expect(write([unread.id])).rejects.toThrow(`overview-source-not-retrieved: Event ${JSON.stringify(unread.id)}`)
    await expect(write([unread.id, foreign.id])).rejects.toThrow(`overview-source-not-in-chapter: Event ${JSON.stringify(foreign.id)}`)
    await expect(write(['fabricated'])).rejects.toThrow('overview-source-unavailable: Event "fabricated"')
    for (const event of [unread, foreign]) {
      const action = { tool: 'dreaming_read', args: { kind: 'event', id: event.id } }
      const read = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, evidenceIds: read.evidenceIds, estimatedTokens: 0 })
    }
    await expect(write([foreign.id])).rejects.toThrow('overview-source-not-in-chapter')
    await write([unread.id])
    expect((await f.reopen()).getMemoryTopic(f.topicId)!.overview[0]!.sourceEventIds).toEqual([unread.id])
  })

  it.each(['unknown-section', 'duplicate-section', 'missing-title', 'outside-title', 'blank-text', 'empty-citations', 'null-entry'] as const)('rejects malformed overview rewrites atomically: %s', async mode => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const before = structuredClone(f.memory.getMemoryTopic(f.topicId))
    const operation: any = { kind: 'rewrite-overview', titles: ['开发'], entries: [{ title: '开发', kind: 'history', text: '内容', sourceEventIds: [f.events[0]!.id] }] }
    if (mode === 'unknown-section') operation.titles = ['不存在']
    if (mode === 'duplicate-section') operation.titles = ['开发', '开发']
    if (mode === 'missing-title') delete operation.entries[0].title
    if (mode === 'outside-title') operation.entries[0].title = '未选中的小节'
    if (mode === 'blank-text') operation.entries[0].text = '  '
    if (mode === 'empty-citations') operation.entries[0].sourceEventIds = []
    if (mode === 'null-entry') operation.entries = [null]
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '不能保存' }, operation] })).rejects.toThrow()
    expect((await f.reopen()).getMemoryTopic(f.topicId)).toEqual(before)
  })
})

async function seedQuotes(f: Awaited<ReturnType<typeof fixture>>, quotes: string) {
  const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
  const snapshot = f.memory.exportSnapshot()
  snapshot.events[0]!.quotes = [quotes]
  const fingerprint = memoryTopicEventFingerprint(snapshot.events[0]!)
  snapshot.memoryTopicState!.topics[0]!.sourceVersions[snapshot.events[0]!.id] = fingerprint
  snapshot.memoryTopicState!.topics[0]!.dependencyVersions![snapshot.events[0]!.id] = fingerprint
  snapshot.memoryTopicState!.projectedVersions[snapshot.events[0]!.id] = fingerprint
  const db = new SqliteStorage({ filename: f.database })
  try { await db.save(f.namespace, snapshot, f.memory.storageRevision) } finally { db.close() }
  await f.memory.reloadFromStorage()
  return fingerprint
}
async function seedOverview(f: Awaited<ReturnType<typeof fixture>>, count: number, detail = '') {
  const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
  const snapshot = f.memory.exportSnapshot()
  snapshot.memoryTopicState!.topics.find(t => t.id === f.topicId)!.overview = Array.from({ length: count }, (_, i) => ({
    kind: 'history', title: '开发', text: `有来源的总览 ${i}。${detail}`, sourceEventIds: [f.events[0]!.id],
  }))
  const db = new SqliteStorage({ filename: f.database })
  try { await db.save(f.namespace, snapshot, f.memory.storageRevision) } finally { db.close() }
  await f.memory.reloadFromStorage()
}
async function pendingProjection(f: Awaited<ReturnType<typeof fixture>>) {
  const event = await f.memory.addEvent({ title: '等待目录投影的新事件', summary: '已有队列，与新对话无关。',
    sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id] })
  return { event, job: (await f.memory.claimNextTopicProjection())! }
}

describe('r3 Dreaming projection wait regressions', () => {
  it('polls a draining projection for two minutes without saving per poll, while heartbeat renews the claim', async () => {
    let now = Date.now()
    const f = await fixture(1, undefined, undefined, () => new Date(now))
    const { job } = await pendingProjection(f)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'r3' })
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const saves = vi.spyOn(SqliteStorage.prototype, 'save')
    try {
      for (let poll = 1; poll <= 600; poll++) {
        now += 200
        if (poll % 100 === 0) await f.memory.dreaming({ kind: 'heartbeat', ...claim(run) })
        run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
        expect(run).toMatchObject({ status: 'running', waitingForProjection: true, calls: 0 })
      }
      expect(saves).toHaveBeenCalledTimes(6)
      expect(Date.parse(run.leaseUntil!)).toBeGreaterThan(now)
      const other = await f.reopen()
      expect(other.exportSnapshot().memoryTopicState!.dreaming).toMatchObject({ id: run.id, waitingForProjection: true })
      await other.failTopicProjection(job.jobId, new Error('projection failed on another connection'))
      run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
      expect(run.waitingForProjection).not.toBe(true)
      expect(run.status).toBe('running')
    } finally { saves.mockRestore() }
  })

  it.each(['complete', 'fail', 'expire'] as const)('waits for the first directory projection and handles %s without an initial chapter', async end => {
    let now = Date.now()
    const f = await fixture(0, undefined, undefined, () => new Date(now))
    await expect(f.memory.dreaming({ kind: 'start', owner: 'r3' })).rejects.toThrow('尚无可整理')
    const { job, event } = await pendingProjection(f)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'r3' })
    expect(run).toMatchObject({ status: 'running', waitingForProjection: true, units: [] })
    expect(await f.memory.claimNextTopicProjection()).toBeNull()
    await f.memory.dreaming({ kind: 'pause', id: run.id })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run.status).toBe('paused')
    const other = await f.reopen()
    expect(await other.claimNextTopicProjection()).toBeNull()
    run = await other.dreaming({ kind: 'resume', id: run.id, owner: 'r3-restarted' })
    if (end === 'complete') await other.completeTopicProjection(job.jobId, { topics: [{ title: '首次章节', description: '新生成', sourceEventIds: [event.id], overview: [] }] })
    else if (end === 'fail') await other.failTopicProjection(job.jobId, new Error('first projection failed'))
    else now += 6 * 60_000
    if (end === 'expire') {
      // Restart can reclaim the expired Dreaming lease while retaining the wait and exclusive reservation.
      await other.reloadFromStorage()
      run = await other.dreaming({ kind: 'resume', id: run.id, owner: 'after-expiry' })
    }
    run = await other.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run.waitingForProjection).not.toBe(true)
    expect(run.calls).toBe(0)
    expect(run.status).toBe(end === 'complete' ? 'running' : 'completed')
    if (end === 'complete') expect(run.units[0]!.eventIds).toEqual([event.id])
    else {
      now += 60_001 // A failed projection retains its ordinary retry backoff.
      expect(other.hasPendingTopicWork()).toBe(true)
    }
  })
})

async function editTopicOutsideDreaming(f: Awaited<ReturnType<typeof fixture>>) {
  const other = await f.reopen()
  const snapshot = other.exportSnapshot()
  snapshot.memoryTopicState!.topics[0]!.title = '并发改名'
  const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
  const db = new SqliteStorage({ filename: f.database })
  try { await db.save(f.namespace, snapshot, other.storageRevision) } finally { db.close() }
}
async function seedLegacyTokenLimit(f: Awaited<ReturnType<typeof fixture>>) {
  const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
  await f.memory.reloadFromStorage()
  const snapshot = f.memory.exportSnapshot()
  Object.assign(snapshot.memoryTopicState!.dreaming!, { tokenLimit: 1000, estimatedTokens: 17769 })
  const storage = new SqliteStorage({ filename: f.database })
  try { await storage.save(f.namespace, snapshot, f.memory.storageRevision) } finally { storage.close() }
}
function directoryTask(options: any) {
  const tasks = options.messages.flatMap((message: any) => message.role === 'user' ? message.content.flatMap((block: any) => {
    if (block.type !== 'text') return []
    try { const value = JSON.parse(block.text); return value.currentDirectoryTask ? [value.currentDirectoryTask] : [] } catch { return [] }
  }) : [])
  expect(tasks.length).toBeGreaterThan(0)
  return tasks.at(-1)
}
async function nativeHost(runtime: StrataGateRuntime, directory: string, stream: (options: any) => AsyncIterable<any>, mountDreamingHost = true, scope: DreamingRun['scope'] = 'directory') {
  const ctx = new Context()
  cleanups.push(async () => { await runtime.close(); await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime); await ctx.plugin(SystemPrompt, {}); await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(SessionStore); await ctx.plugin(SessionProjections); await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlPersistence, { root: join(directory, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
  ctx.on('llm/stream', stream)
  if (mountDreamingHost) runtime.setDreamingHost(new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: 'fixture' })), scope)
  return ctx
}
function* nativeCall(name: string, args: unknown, id = 'call', index = 0) {
  yield { type: 'tool-call-delta', index, id, name, argumentsDelta: JSON.stringify(args) }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

describe('Dreaming V2 across real DSH sessions and tools', () => {
  it('records only new or updated blocks and open messages after the previous discovery', async () => {
    const f = await fixture(0)
    const first = f.block
    const oldMessage = { ...first.l5Raw[0]!, id: 'old-tail' }
    const baseline = discoverDreaming([first], [oldMessage], [])
    const updated = { ...first, l0Title: 'updated title' }
    const nextMessage = { ...oldMessage, id: 'new-tail', createdAt: '2026-11-22T00:00:00.000Z' }
    const result = discoverDreaming([updated], [oldMessage, nextMessage], [], baseline.versions)
    expect(result.units[0]).toMatchObject({ blockIds: [first.id], messageIds: ['new-tail'], recentActivity: true })
    expect(discoverDreaming([updated], [oldMessage, nextMessage], [], result.versions).units).toEqual([])
  })
  it('bounds open-message previews and exposes every changed open message through paged search', async () => {
    const f = await fixture(0)
    const memory = await StrataGate.open({ database: f.database, namespace: 'open-message-preview', blockTurnSize: 100, disableElementProjection: true })
    try {
      for (let i = 0; i < 12; i++) await memory.appendTurn({ user: `open message ${i}`, assistant: 'ok' })
      const run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      const payload = dreamingPayload(memory, run) as any
      expect(run.units[0]!.messageIds).toHaveLength(24)
      expect(payload.openMessages).toHaveLength(16)
      expect(payload.changeCounts.openMessages).toBe(24)
      const first = (await dreamingTool(memory, run, { tool: 'dreaming_search', args: { kind: 'changes', changeKind: 'openMessages', query: '', limit: 20 } })).result as any
      const second = (await dreamingTool(memory, run, { tool: 'dreaming_search', args: { kind: 'changes', changeKind: 'openMessages', query: '', limit: 20, offset: first.nextOffset } })).result as any
      expect([first.total, first.items.length, first.nextOffset, second.items.length, second.nextOffset]).toEqual([24, 20, 20, 4, null])
    } finally { await memory.close() }
  })
  it('exposes only authorized native workspace reads and guards paths and reporting', async () => {
    const f = await fixture(1, undefined, directory => 'dsh:project:' + createHash('sha256')
      .update(join(directory, 'workspace').replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 20))
    const cwd = join(f.directory, 'workspace')
    const other = join(f.directory, 'outside')
    await mkdir(cwd); await mkdir(other); await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'queue.ts'), 'SQLite WAL')
    await symlink(other, join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const runtime = runtimeFor(f.database, async () => { throw new Error('Expected native Dreaming') })
    const executed: string[] = []
    const calls: Array<[string, Record<string, string>, boolean]> = [
      ['read', { file_path: 'queue.ts' }, true], ['read', { filePath: 'queue.ts' }, true], ['glob', { path: '.' }, true],
      ['grep', { path: 'src' }, true], ['glob', {}, true],
      ['read', { filePath: 'queue.ts' }, true], ['glob', { path: 'src' }, true],
      ['grep', { path: '.' }, true], ['glob', {}, true],
      ['read', {}, false], ['read', { file_path: '' }, false],
      ['read', { file_path: '../outside/notes.txt' }, false], ['read', { file_path: '.env.local' }, false],
      ['read', { file_path: 'queue.ts', filePath: '../outside/notes.txt' }, false],
      ['read', { filePath: '../outside/notes.txt' }, false],
      ['read', { filePath: join(other, 'notes.txt') }, false],
      ['grep', { path: 'link/missing' }, false], ['read', { filePath: '.env.local' }, false],
      ['glob', { path: '.git' }, false], ['grep', { path: 'private.sqlite' }, false],
      ['write', {}, false], ['edit', {}, false], ['bash', {}, false],
    ]
    let step = 0, reportingChecked = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (step === 0) {
        const agent = ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!
        for (const [name, args] of calls.filter(call => !call[2])) {
          const result = await agent.ctx.tools.execute({ name, arguments: args, agent, callId: `guard-${name}` as any, signal: new AbortController().signal })
          expect(result.isError).toBe(true)
        }
      }
      const call = calls.filter(item => item[2])[step++]
      if (call) {
        expect(options.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(['read', 'glob', 'grep']))
        yield* nativeCall(call[0], call[1], `workspace-${step}`)
      } else if (step === calls.filter(item => item[2]).length + 1) yield* nativeCall('dreaming_finish', {})
      else {
        expect(options.tools.some((tool: { name: string }) => tool.name === 'dreaming_search')).toBe(true)
        const agent = ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!
        for (const name of ['read', 'glob', 'grep', 'dreaming_search', 'dreaming_write', 'write']) {
          const result = await agent.ctx.tools.execute({ name, arguments: {}, agent, callId: `report-${name}` as any, signal: new AbortController().signal })
          expect(JSON.stringify(result)).toContain('本轮整理已完成')
        }
        reportingChecked = true
        yield { type: 'text-delta', index: 0, text: '整理完毕。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }, true, 'memory')
    for (const name of ['read', 'glob', 'grep', 'write', 'edit', 'bash']) ctx.tools.register(defineTool({
      name, description: 'host tool', parameters: { filePath: { type: 'string' }, file_path: { type: 'string' }, path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => { executed.push(`${name}:${JSON.stringify(args)}`); return 'host execution succeeded' },
    }))
    await ctx.agents.create({ sessionId: 'workspace-owner' as any, meta: { cwd } })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(reportingChecked, JSON.stringify({ step, executed, status: await runtime.adminDreamingStatus(f.namespace) })).toBe(true), { timeout: 15_000 })
    expect(executed).toEqual(calls.filter(call => call[2]).map(([name, args]) => `${name}:${JSON.stringify(args)}`))
  }, 20_000)

  it('allows native and fallback reads in every 0.4 project directory and blocks escapes', async () => {
    const f = await fixture(1, undefined, 'dsh:workspace:multi')
    const main = join(f.directory, 'main'), extra = join(f.directory, 'extra'), outside = join(f.directory, 'outside')
    await mkdir(main); await mkdir(extra); await mkdir(outside)
    await writeFile(join(main, 'one.txt'), 'main marker'); await writeFile(join(extra, 'two.txt'), 'extra marker')
    await symlink(outside, join(extra, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const alias = join(f.directory, 'extra-alias')
    await symlink(extra, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const runtime = runtimeFor(f.database, async () => { throw new Error('Expected native Dreaming') })
    vi.spyOn(runtime, 'workspaceProjectDirectories').mockReturnValue([main, extra])
    let checked = false
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      if (!checked) {
        const agent = ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!
        const invoke = (name: string, args: Record<string, unknown>) => agent.ctx.tools.execute({ name, arguments: args, agent, callId: `multi-${name}` as any, signal: new AbortController().signal })
        expect((await invoke('read', { file_path: join(extra, 'two.txt') })).isError).toBe(false)
        expect(JSON.stringify(await invoke('dreaming_workspace', { kind: 'read', path: join(extra, 'two.txt') }))).toContain('extra marker')
        expect((await invoke('read', { file_path: join(alias, 'two.txt') })).isError).toBe(false)
        expect(JSON.stringify(await invoke('dreaming_workspace', { kind: 'read', path: join(alias, 'two.txt') }))).toContain('extra marker')
        expect(JSON.stringify(await invoke('dreaming_workspace', { kind: 'read', path: 'one.txt' }))).toContain('main marker')
        for (const path of [join(outside, 'no.txt'), join(extra, 'escape', 'no.txt'), join(alias, '.env'), '../outside/no.txt']) {
          expect((await invoke('read', { file_path: path })).isError).toBe(true)
          expect((await invoke('dreaming_workspace', { kind: 'read', path })).isError).toBe(true)
        }
        checked = true
        yield* nativeCall('dreaming_finish', {})
      } else { yield { type: 'text-delta', index: 0, text: '整理完毕。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }, true, 'memory')
    ctx.tools.register(defineTool({ name: 'read', description: 'host read', parameters: { file_path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'ok' }))
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(checked).toBe(true), { timeout: 15000 })
  }, 20000)

  it('uses the safe workspace fallback when the host has no native reads', async () => {
    const f = await fixture(1, undefined, directory => 'dsh:project:' + createHash('sha256')
      .update(join(directory, 'workspace').replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 20))
    const cwd = join(f.directory, 'workspace'), outside = join(f.directory, 'outside')
    await mkdir(cwd); await mkdir(outside); await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'src', 'queue.ts'), 'SQLite WAL marker')
    await writeFile(join(cwd, '.env'), 'PRIVATE_MARKER')
    await symlink(outside, join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const runtime = runtimeFor(f.database, async () => { throw new Error('Expected native Dreaming') })
    let checked = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (!checked) {
        expect(options.tools.map((tool: {name: string}) => tool.name)).toContain('dreaming_workspace')
        const agent = ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!
        const invoke = (args: Record<string, unknown>) => agent.ctx.tools.execute({ name: 'dreaming_workspace', arguments: args, agent, callId: 'fallback-test' as any, signal: new AbortController().signal })
        expect(JSON.stringify(await invoke({kind:'list', path:'.', recursive:true}))).toContain('src/queue.ts')
        expect(JSON.stringify(await invoke({kind:'search', path:'.', query:'SQLite'}))).toContain('SQLite WAL marker')
        expect(JSON.stringify(await invoke({kind:'read', path:'src/queue.ts'}))).toContain('SQLite WAL marker')
        for (const path of ['.env', '../outside', 'link']) expect(JSON.stringify(await invoke({kind:'read', path}))).toContain('error')
        checked = true
        yield* nativeCall('dreaming_finish', {})
      } else { yield { type: 'text-delta', index: 0, text: '整理完毕。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }, true, 'memory')
    await ctx.agents.create({ sessionId: 'workspace-owner' as any, meta: { cwd } })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(checked).toBe(true), {timeout: 15000})
  }, 20000)

  it('does not expose native workspace tools in a non-workspace memory space', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('Expected native Dreaming') })
    let checked = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      expect(options.tools.map((tool: { name: string }) => tool.name)).not.toEqual(expect.arrayContaining(['read']))
      const agent = ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!
      for (const name of ['read', 'glob', 'grep']) {
        expect(options.tools.some((tool: { name: string }) => tool.name === name)).toBe(false)
        const result = await agent.ctx.tools.execute({ name, arguments: {}, agent, callId: `deny-${name}` as any, signal: new AbortController().signal })
        expect(JSON.stringify(result)).toContain('Dreaming 仅可使用授权整理工具')
      }
      checked = true
      yield* nativeCall('dreaming_finish', {})
    }, true, 'memory')
    for (const name of ['read', 'glob', 'grep']) ctx.tools.register(defineTool({ name, description: 'host tool', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'unexpected' }))
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(checked).toBe(true), { timeout: 10_000 })
  })

  async function inspectSource(memory: StrataGate, run: DreamingRun, kind: string, id: string) {
    const action = { tool: 'dreaming_read', args: { kind, id } }
    const { result, evidenceIds } = await dreamingTool(memory, run, action)
    return memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...action, result }, evidenceIds, estimatedTokens: 0 })
  }

  it('finds session experiences when Dreaming searches for maintenance', async () => {
    const f = await fixture(1)
    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    run = await inspectSource(f.memory, run, 'event', f.events[0]!.id)
    run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', estimatedTokens: 0,
      trace: { tool: 'dreaming_search', args: { kind: 'experiences', query: 'marker' }, result: { items: [] } } })
    const experience = await f.memory.editDreamingExperience(claim(run), {
      kind: 'create', title: 'marker session method', content: 'A useful method.', scope: 'session', sourceEventIds: [f.events[0]!.id],
    })
    expect(f.memory.searchExperiences('marker')).toEqual([])
    const result = (await dreamingTool(f.memory, run, { tool: 'dreaming_search', args: { kind: 'experiences', query: 'marker' } })).result
    expect(result).toMatchObject({ items: [{ id: experience.id, scope: 'session' }] })
  })

  it('can repair an experience with an archived source after reopening without exposing forgotten evidence', async () => {
    const f = await fixture(2, 'Use SQLite WAL when the queue has concurrent writers.')
    const old = f.events[0]!, alternative = f.events[1]!
    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    run = await inspectSource(f.memory, run, 'event', old.id)
    run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', estimatedTokens: 0,
      trace: { tool: 'dreaming_search', args: { kind: 'experiences', query: 'SQLite' }, result: { items: [] } } })
    const experience = await f.memory.editDreamingExperience(claim(run), {
      kind: 'create', title: 'SQLite WAL', content: 'Use WAL with concurrent writers.', scope: 'project', sourceEventIds: [old.id],
    })
    await f.memory.dreaming({ ...claim(run), kind: 'finish-unit' })
    expect(await f.memory.selectDuplicateEvent({
      leftId: old.id, rightId: alternative.id, leftFingerprint: eventDuplicateFingerprint(old),
      rightFingerprint: eventDuplicateFingerprint(alternative), exact: false, similarity: 1,
    }, alternative.id)).toBe(true)
    const reopened = await f.reopen()
    expect(reopened.searchExperiences('SQLite')).toEqual([])
    run = (await reopened.startMemoryDreaming('owner', 'automatic', {}))!
    expect(dreamingPayload(reopened, run)).toMatchObject({ experiencesToReview: [{ id: experience.id }] })
    run = await inspectSource(reopened, run, 'experience', experience.id!)
    const msg = f.block.l5Raw[0]!.id
    run = await inspectSource(reopened, run, 'message', msg)
    await reopened.editDreamingExperience(claim(run), {
      kind: 'update', id: experience.id!, title: 'SQLite WAL', content: 'Enable WAL when the queue has concurrent writers.', sourceMessageIds: [msg],
    })
    expect(reopened.searchExperiences('SQLite')).toMatchObject([{ id: experience.id, status: 'active', sourceEventIds: [], sourceMessageIds: [msg] }])
    await reopened.forgetEvent(alternative.id)
    expect(reopened.searchExperiences('SQLite', 12, 0, true)).toEqual([])
  })

  it('rejects moving session Event evidence across threads and keeps the original owner on correction', async () => {
    const f = await fixture(0)
    const first = (await f.memory.appendTurn({ threadId: 'alpha', user: 'The alpha build finished.', assistant: 'Saved.' })).sealedBlock!
    const second = (await f.memory.appendTurn({ threadId: 'beta', user: 'The beta build failed.', assistant: 'Saved.' })).sealedBlock!
    const a = first.l5Raw[0]!.id, b = second.l5Raw[0]!.id
    const event = await f.memory.addEvent({ title: 'Build', summary: 'Wrong result', scope: 'session',
      temporal: { threadId: 'alpha' }, sourceBlockId: first.id, sourceMessageIds: [a] })
    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    run = await inspectSource(f.memory, run, 'event', event.id)
    run = await inspectSource(f.memory, run, 'message', a)
    run = await inspectSource(f.memory, run, 'message', b)
    const edit = { kind: 'update' as const, id: event.id, title: 'Build finished', summary: 'The alpha build finished.' }
    await expect(f.memory.editDreamingEvent(claim(run), { ...edit, sourceMessageIds: [a, b] })).rejects.toThrow('own session')
    await expect(f.memory.editDreamingEvent(claim(run), { ...edit, sourceMessageIds: [b] })).rejects.toThrow('own session')
    expect(f.memory.listEvents().find(card => card.id === event.id)).toMatchObject({ title: 'Build', sourceMessageIds: [a] })
    await f.memory.editDreamingEvent(claim(run), { ...edit, sourceMessageIds: [a], temporal: { threadId: 'beta' } })
    expect(f.memory.listEvents().find(card => card.id === event.id)).toMatchObject({
      title: 'Build finished', temporal: { threadId: 'alpha' }, sourceMessageIds: [a],
    })
  })

  it.each(['background', 'Dreaming'] as const)('rebuilds an invalidated overview via %s while preserving unaffected prose', async writer => {
    const f = await fixture(0, 'Keep the queue and use WAL.')
    const source = { sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id], scope: 'project' as const }
    const corrected = await f.memory.addEvent({ ...source, title: 'Discard queue', summary: 'Wrong queue recommendation' })
    const unchanged = await f.memory.addEvent({ ...source, title: 'Use WAL', summary: 'Keep WAL enabled' })
    const section = 'Recovery'
    const entry = (text: string, id: string) => ({ kind: 'decision' as const, title: section, text, sourceEventIds: [id] })
    const obsolete = entry('Discard the queue before restarting.', corrected.id)
    const retained = entry('Keep WAL enabled.', unchanged.id)
    const replacement = entry('Preserve the queue before restarting.', corrected.id)
    const result = (ids: string[], overview: typeof obsolete[], topicId?: string) => ({ topics: [{
      ...(topicId ? { topicId } : {}), title: 'SQLite', description: 'SQLite recovery', sourceEventIds: ids,
      sections: [{ title: section, sourceEventIds: ids }], overview,
    }] })
    const seed = (await f.memory.claimNextTopicProjection())!
    const { topicIds: [topicId] } = await f.memory.completeTopicProjection(seed.jobId, result([corrected.id, unchanged.id], [obsolete, retained]))
    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    run = await inspectSource(f.memory, run, 'event', corrected.id)
    run = await inspectSource(f.memory, run, 'message', source.sourceMessageIds[0]!)
    await f.memory.editDreamingEvent(claim(run), { kind: 'update', id: corrected.id, title: 'Preserve queue', summary: replacement.text,
      sourceMessageIds: source.sourceMessageIds })
    const reopened = await f.reopen()
    expect(reopened.getMemoryTopic(topicId!)?.overview).toEqual([retained])
    if (writer === 'Dreaming') {
      run = await inspectSource(reopened, run, 'event', corrected.id)
      await reopened.dreaming({ ...claim(run), kind: 'apply', topicId: topicId!, topicVersion: reopened.getDreamingTopicVersion(topicId!)!,
        operations: [{ kind: 'append-overview', title: section, entries: [replacement] }] })
      await reopened.dreaming({ ...claim(run), kind: 'finish-unit' })
      expect(await reopened.claimNextTopicProjection()).toBeNull()
    } else {
      await reopened.dreaming({ ...claim(run), kind: 'finish-unit' })
      const job = (await reopened.claimNextTopicProjection())!
      expect(job.events.map(event => [event.id, event.title])).toEqual([[corrected.id, 'Preserve queue']])
      expect(job.existingTopics.map(topic => topic.id)).toContain(topicId)
      await reopened.completeTopicProjection(job.jobId, result([corrected.id], [replacement], topicId))
    }
    expect(reopened.getMemoryTopic(topicId!)?.overview).toEqual(expect.arrayContaining([retained, replacement]))
    expect(reopened.getMemoryTopic(topicId!)?.overview).toHaveLength(2)
  })

  it('hands affected experience back to Dreaming and restores it to ordinary search with current evidence', async () => {
    const f = await fixture(0, 'SQLite requires keeping the queue across a restart.')
    const source = { sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id], scope: 'project' as const }
    const event = await f.memory.addEvent({ ...source, title: 'Discard queue', summary: 'Misread the SQLite advice' })
    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    run = await inspectSource(f.memory, run, 'event', event.id)
    run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', estimatedTokens: 0,
      trace: { tool: 'dreaming_search', args: { kind: 'experiences', query: 'SQLite' }, result: { items: [] } } })
    const exp = await f.memory.editDreamingExperience(claim(run), { kind: 'create', title: 'SQLite recovery', content: 'Discard the queue.',
      scope: 'project', sourceEventIds: [event.id] })
    expect(f.memory.searchExperiences('SQLite').map(item => item.id)).toEqual([exp.id])
    run = await inspectSource(f.memory, run, 'message', source.sourceMessageIds[0]!)
    const edit = await f.memory.editDreamingEvent(claim(run), { kind: 'update', id: event.id, title: 'Preserve queue',
      summary: 'Keep the queue across a restart.', sourceMessageIds: source.sourceMessageIds })
    expect(edit.experiencesToReview).toEqual([exp.id])
    expect(f.memory.searchExperiences('SQLite')).toEqual([])
    const reopened = await f.reopen()
    const pending = reopened.exportSnapshot().memoryTopicState!.dreaming!
    expect(dreamingPayload(reopened, pending)).toMatchObject({ experiencesToReview: [{ id: exp.id, title: 'SQLite recovery' }] })
    // If the evidence could not be resolved before finishing, the next round still sees the pending review.
    await reopened.dreaming({ ...claim(pending), kind: 'finish-unit' })
    run = (await reopened.startMemoryDreaming('owner', 'automatic', {}))!
    expect(dreamingPayload(reopened, run)).toMatchObject({ experiencesToReview: [{ id: exp.id }] })
    run = await inspectSource(reopened, run, 'experience', exp.id!)
    const repair = { kind: 'update' as const, id: exp.id!, title: 'SQLite recovery', content: 'Keep the queue before restarting.' }
    await expect(reopened.editDreamingExperience(claim(run), repair)).rejects.toThrow('current evidence')
    run = await inspectSource(reopened, run, 'event', event.id)
    await reopened.editDreamingExperience(claim(run), { ...repair, sourceEventIds: [event.id] })
    expect(reopened.searchExperiences('SQLite')).toMatchObject([{ id: exp.id, content: repair.content,
      status: 'active', sourceEventIds: [event.id], sourceMessageIds: source.sourceMessageIds }])
    await reopened.dreaming({ ...claim(run), kind: 'finish-unit' })
    expect(await reopened.startMemoryDreaming('owner', 'automatic', {})).toBeNull()
  })

  it('repairs cross-session memory, resumes without replay, and completes the whole round once', async () => {
    const f = await fixture(0)
    const date = '2026-11-10'
    const add = async (threadId: string, user: string, createdAt = `${date}T12:00:00Z`) => {
      const turn = await f.memory.appendTurn({ threadId, user, assistant: '记录。', createdAt })
      return turn.sealedBlock!
    }
    const first = await add('first', 'SqliteLock：两进程写入失败。关闭持锁进程后重试成功。')
    const second = await add('second', 'SqliteLock 再次出现。先持久化队列，关闭持锁进程后重试，重启也没有重复写入。', '2026-11-12T12:00:00Z')
    const third = await add('third', '确认部署计划 A 变为 B；此前 A 确实执行过。', '2026-11-13T12:00:00Z')
    for (let index = 0; index < 23; index++) await add(`archive-${index}`, `已归档的正常工作 ${index}`)
    const cards = async (block: typeof first, title: string, summary: string, happenedStart?: string) => f.memory.addEvent({
      title, summary, scope: 'project', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      temporal: { ...(happenedStart ? { happenedStart } : {}) },
    })
    const keep = await cards(first, '处理 SQLite 写锁', '先关闭持锁进程。')
    const duplicate1 = await cards(second, '处理 SQLite 写锁', '关闭持锁进程后再重试。')
    const duplicate2 = await cards(first, '处理 SQLite 写锁', '同一处理记录重复。')
    const old = await cards(first, '部署计划 A', '最初选择 A。', '2026-11-10')
    const newer = await cards(third, '部署计划 B', '后来选择 B。', '2026-11-13')
    const wrong = await cards(third, '虚构决定 Omega', '模型误抽取了从未发生的决定。')
    const toCorrect = await cards(second, '必须清空队列', '错误地把持久化队列提取成清空队列。')
    for (let index = 0; index < 45; index++) {
      await cards(third, `增量巡检事件 ${index}`, `普通变更记录 ${index}。`)
    }
    const forgottenBlock = await add('forgotten', 'PrivateRecallSentinel')
    const hidden = await cards(forgottenBlock, '需遗忘的事实', '用户要求忘记。')
    await f.memory.forgetEvent(hidden.id)
    let topicId = ''
    for (;;) {
      const job = await f.memory.claimNextTopicProjection()
      if (!job) break
      const ids = job.events.map(event => event.id)
      const result = await f.memory.completeTopicProjection(job.jobId, { topics: [{ ...(topicId ? { topicId } : {}),
        title: '部署维护', description: '部署与写锁', sourceEventIds: ids, sections: [{ title: '维护', sourceEventIds: ids }],
        overview: ids.includes(wrong.id) ? [{ kind: 'decision', title: '维护', text: 'Omega 是一项部署决定。', sourceEventIds: [wrong.id] }] : [] }] })
      topicId = result.topicIds[0]!
    }
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const storage = new SqliteStorage({ filename: f.database })
    try {
      const state = f.memory.exportSnapshot()
      state.graphNodes = [{ id: 'stale-omega', name: '虚构 Omega', type: 'project', currentState: '虚构状态',
        aliases: [], status: 'active', confidence: 1, sourceEventIds: [wrong.id], facts: [],
        createdAt: `${date}T12:00:00Z`, updatedAt: `${date}T12:00:00Z` }]
      await storage.save(f.namespace, state, f.memory.storageRevision)
    } finally { await storage.close() }

    const runtime = runtimeFor(f.database, async () => { throw new Error('DSH native host is required') })
    await runtime.dailyNotes.write(f.namespace, { date, title: 'SQLite 写锁', content: '今天仍被写锁阻塞。重复占位。' })
    const originalNote = (await runtime.dailyNotes.read(f.namespace, { date })).content!
    const messages = [first, second, third].map(block => block.l5Raw[0]!.id)
    const eventRead = (id: string) => ['dreaming_read', { kind: 'event', id }] as const
    const rawRead = (id: string) => ['dreaming_read', { kind: 'message', id }] as const
    const merge = { target: 'event', kind: 'merge', id: keep.id, otherIds: [duplicate1.id, duplicate2.id], title: '处理 SQLite 写锁', summary: '关闭持锁进程后再重试。' }
    const beforeRestart = [
      ['dreaming_search', { kind: 'raw', query: 'SqliteLock' }] as const,
      ...messages.map(rawRead), ...[keep, duplicate1, duplicate2].map(card => eventRead(card.id)),
      ['dreaming_write', merge] as const,
    ]
    let firstStep = 0
    let reachedCommit = false
    let exposedV2Tools: string[] = []
    let exposedV2Read: any
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (firstStep === 0) {
        exposedV2Tools = (options.tools ?? []).map((tool: any) => tool.name).sort()
        exposedV2Read = (options.tools ?? []).find((tool: any) => tool.name === 'dreaming_read')
      }
      const step = beforeRestart[firstStep++]
      if (step) { yield* nativeCall(step[0], step[1], `v2-before-${firstStep}`); return }
      reachedCommit = true
      await new Promise<void>(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'finish', reason: { kind: 'aborted' } }
    }, true, 'memory')
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(reachedCommit).toBe(true), { timeout: 15_000 })
    const started = (await runtime.adminDreamingStatus(f.namespace) as any).run
    expect(started).toMatchObject({ scope: 'memory', total: 1, changedBatches: 1 })
    expect(exposedV2Tools).toEqual(['dreaming_finish', 'dreaming_read', 'dreaming_search', 'dreaming_write'])
    expect(exposedV2Read.parameters.properties.limit.description).toContain('小节数，最多 20')
    expect(exposedV2Read.parameters.properties.limit.description).toContain('字符数，最多 12000')
    const rawResult = JSON.stringify(ctx.agents.get(started.sessionId)!.session.deriveMessages())
    expect(rawResult).toContain(second.l5Raw[0]!.id)
    expect(rawResult).not.toContain('PrivateRecallSentinel')
    await runtime.close()
    await ctx.fiber.dispose()

    const next = runtimeFor(f.database, async () => { throw new Error('DSH native host is required') })
    const inspect = await f.reopen()
    const steps: Array<readonly [string, Record<string, unknown>] | (() => Promise<readonly [string, Record<string, unknown>]>)> = [
      ['dreaming_write', merge],
      eventRead(old.id), eventRead(newer.id),
      ['dreaming_write', { target: 'event', kind: 'supersede', id: newer.id, otherIds: [old.id], reason: '11 月 13 日改为 B，保留先前计划。' }],
      eventRead(wrong.id),
      ['dreaming_write', { target: 'event', kind: 'delete', id: wrong.id, reason: '原文未曾出现 Omega。' }],
      eventRead(toCorrect.id),
      ['dreaming_write', { target: 'event', kind: 'update', id: toCorrect.id, title: '保留持久化队列', summary: '重启前保留队列以免重复写入。', sourceMessageIds: [messages[1]] }],
      ['dreaming_write', { target: 'event', kind: 'create', title: '重启后继续待写队列', summary: '已验证重启没有重复写入。', scope: 'project', sourceMessageIds: [messages[1]] }],
      ['dreaming_search', { kind: 'experiences', query: 'SqliteLock' }],
      ['dreaming_write', { target: 'experience', kind: 'create', title: 'SqliteLock 排查', content: '先定位持锁进程，再重试。', scope: 'project', sourceMessageIds: messages.slice(0, 2) }],
      async () => { await inspect.reloadFromStorage(); return ['dreaming_read', { kind: 'experience', id: inspect.listExperiences()[0]!.id }] },
      async () => { await inspect.reloadFromStorage(); return ['dreaming_write', { target: 'experience', kind: 'update', id: inspect.listExperiences()[0]!.id,
        title: 'SqliteLock 排查', content: '先持久化队列，再关闭持锁进程并重试。重启后核对未重复写入。' }] },
      ['dreaming_read', { kind: 'daily', id: date }],
      ['dreaming_write', { target: 'daily', date, title: 'SQLite 写锁', old_text: '重复占位。', content: '', version: dreamingTopicVersion(originalNote) }],
      ['dreaming_read', { kind: 'topic', id: topicId }],
      async () => { await inspect.reloadFromStorage(); return ['dreaming_write', { target: 'directory', topicId, version: inspect.getDreamingTopicVersion(topicId),
        operations: [{ kind: 'rename-section', from: '维护', title: '部署与恢复' }] }] },
      ...Array.from({ length: 14 }, (_, index) => ['dreaming_search', { kind: 'raw', query: `unrelated-query-${index}` }] as const),
      ['dreaming_finish', { summary: '本轮已整理' }],
    ]
    let nextStep = 0
    const nextCtx = await nativeHost(next, f.directory, async function* () {
      const step = steps[nextStep++]
      if (step) {
        const [tool, args] = typeof step === 'function' ? await step() : step
        yield* nativeCall(tool, args, `v2-after-${nextStep}`)
        if (tool === 'dreaming_finish' && nextStep === steps.length) {
          for (const chunk of nativeCall(tool, args, 'duplicate-finish')) {
            yield chunk.type === 'tool-call-delta' ? { ...chunk, index: 1 } : chunk
          }
        }
      } else { yield { type: 'text-delta', index: 0, text: '整理完毕。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }, true, 'memory')
    await next.adminDreamingControl(f.namespace, 'resume', started.id)
    await vi.waitFor(async () => expect((await next.adminDreamingStatus(f.namespace) as any).run).toMatchObject({
      status: 'completed', sessionId: started.sessionId, completed: 1,
    }), { timeout: 25_000 })
    await nextCtx.agents.get(started.sessionId)?.whenIdle()
    const history = JSON.stringify(nextCtx.agents.get(started.sessionId)!.session.deriveMessages())
    expect(history).toContain('本轮整理已完成，请直接回复本轮实际改动。')
    expect(history).toContain('整理完毕。')
    await inspect.reloadFromStorage()
    expect(inspect.listEvents().find(card => card.id === keep.id)?.sourceMessageIds).toEqual(messages.slice(0, 2))
    expect(inspect.listEvents().filter(card => [wrong.id, duplicate1.id, duplicate2.id].includes(card.id))).toEqual([])
    expect(inspect.listEvents().find(card => card.id === old.id)).toMatchObject({ status: 'superseded', supersededBy: newer.id })
    expect(inspect.listEvents().find(card => card.id === newer.id)).toMatchObject({ status: 'active', temporal: { supersedesEventIds: [old.id] } })
    expect(inspect.listEvents().find(card => card.id === toCorrect.id)?.title).toBe('保留持久化队列')
    expect(inspect.listEvents().some(card => card.title === '重启后继续待写队列')).toBe(true)
    expect((await inspect.searchEvents('部署计划', { limit: 20, trackRetrieval: false })).map(hit => hit.event.id)).toEqual(expect.arrayContaining([old.id, newer.id]))
    expect(await inspect.searchEvents('Omega', { trackRetrieval: false })).toEqual([])
    expect(inspect.getMemoryTopic(topicId)).toMatchObject({ overview: [], sections: [{ title: '部署与恢复' }] })
    expect(inspect.listGraphNodes().flatMap(node => node.sourceEventIds)).not.toContain(wrong.id)
    expect(next.graphEnabled).toBe(false)
    expect(inspect.searchExperiences('SqliteLock')).toMatchObject([{ content: '先持久化队列，再关闭持锁进程并重试。重启后核对未重复写入。', sourceMessageIds: messages.slice(0, 2) }])
    expect((await next.dailyNotes.read(f.namespace, { date })).content).toContain('今天仍被写锁阻塞。')
    expect((await next.dailyNotes.read(f.namespace, { date })).content).not.toContain('重复占位')
    expect(inspect.listBlocks().flatMap(block => block.l5Raw.map(message => message.id))).toEqual(expect.arrayContaining(messages))
    expect(inspect.exportSnapshot().usageReceipts).toHaveLength(0)
    const completedStatus = (await next.adminDreamingStatus(f.namespace) as any).run
    expect(completedStatus.changedBatches).toBe(9)
    expect(completedStatus.changes).toMatchObject({ editedEvents: 4, deletedEvents: 3, experiences: 2 })
    expect(completedStatus.changes.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'event-edit', id: keep.id }),
      expect.objectContaining({ kind: 'event-delete', id: wrong.id, deleted: true }),
      expect.objectContaining({ kind: 'experience', id: inspect.listExperiences()[0]!.id }),
      expect.objectContaining({ kind: 'daily-note', id: date }),
    ]))
    expect(await inspect.startMemoryDreaming('no-self-trigger', 'automatic', await next.dailyNotes.versions(f.namespace))).toBeNull()
  }, 60_000)

  it('starts manually without Events and only starts automatically after idle time and with new changes', async () => {
    const f = await fixture(0)
    const write = vi.fn(async () => ({ title: '来信', paragraphs: ['有新的进展。'], signature: '整理助手' }))
    const runtime = runtimeFor(f.database, async () => { throw new Error('Expected native Dreaming') }, false, write)
    const host = { run: vi.fn(async (namespace: string, run: DreamingRun) => {
      const store = new DailyLetters(f.database)
      try {
        expect(store.due(Date.now())).toEqual([])
        await runtime.dreamingExecute(namespace, run.id, { tool: 'dreaming_finish', args: {} }, run.epoch, run.cursor)
      } finally { store.close() }
    }), open: async () => '', close: async () => {} }
    runtime.setDreamingHost(host)
    const internal = runtime as unknown as { lastMainActivity: number; checkAutomaticDreaming(now: number): Promise<void> }
    const start = Date.now()
    internal.lastMainActivity = start
    await internal.checkAutomaticDreaming(start + DREAMING_IDLE_TIME - 1)
    expect(host.run).not.toHaveBeenCalled()
    await internal.checkAutomaticDreaming(start + DREAMING_IDLE_TIME)
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus(f.namespace) as any).run?.status).toBe('completed'))
    expect(host.run.mock.calls[0]?.[1].trigger).toBe('automatic')
    await (runtime as any).checkDreamingLetters()
    expect(write).toHaveBeenCalledTimes(1)
    await f.memory.reloadFromStorage()
    await f.memory.appendTurn({ user: '新的输入', assistant: '记录。' })
    await internal.checkAutomaticDreaming(start + DREAMING_IDLE_TIME + 60_001)
    expect(host.run).toHaveBeenCalledTimes(1)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(2))
    expect(host.run.mock.calls[1]?.[1].trigger).toBe('manual')
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus(f.namespace) as any).run?.status).toBe('completed'))
    await (runtime as any).checkDreamingLetters()
    expect(write).toHaveBeenCalledTimes(1)
  })
})
async function historyController(ctx: Context) {
  await ctx.plugin(SessionQuery, { path: ':memory:', openAt: 'never' })
  // Exercise the host's actual history implementation, not a navigation stub.
  const entry = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/package.json')
  const { SessionHistoryController } = await import(pathToFileURL(join(dirname(entry), 'lib/types/history.js')).href)
  return new SessionHistoryController(ctx, () => {})
}

describe('directory Dreaming persistence and source-only tools', () => {
  it('returns a structured missing-history result and preserves unrelated host failures', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('unused') })
    const run = await f.memory.dreaming({ kind: 'start', owner: 'test' })
    const { MissingDreamingSession } = await import('../src/dreaming-session-missing.js')
    const open = vi.fn(async (): Promise<string> => { throw new MissingDreamingSession() })
    runtime.setDreamingHost({ run: async () => {}, open, close: async () => {}, isSessionArchived: () => true })
    expect(await runtime.adminDreamingSession(f.namespace, run.id)).toEqual({ available: false, reason: expect.stringContaining('已保存的记忆改动仍保留') })
    open.mockRejectedValueOnce(new Error('network failure'))
    await expect(runtime.adminDreamingSession(f.namespace, run.id)).rejects.toThrow('network failure')
    open.mockResolvedValueOnce('history')
    await expect(runtime.adminDreamingSession(f.namespace, run.id)).rejects.toThrow('请先在侧栏取消归档')
    vi.spyOn(runtime, 'dreamingRun').mockResolvedValueOnce({ ...run, status: 'completed' })
    open.mockResolvedValueOnce('history')
    expect(await runtime.adminDreamingSession(f.namespace, run.id)).toEqual({ sessionId: 'history', archived: true })
  })
  it('starts, pauses, opens history, resumes and disposes through the actually mounted plugin scope', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dreaming-mounted-workspace-'))
    cleanups.push(() => rm(cwd, { recursive: true, force: true }))
    const namespace = 'dsh:project:' + createHash('sha256').update(cwd.replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 20)
    const f = await fixture(1, undefined, namespace)
    const unused = runtimeFor(f.database, async () => { throw new Error('not used') })
    let release!: () => void, requests = 0, finished = false
    const ctx = await nativeHost(unused, f.directory, async function* (options) {
      requests++
      if (!finished) {
        await new Promise<void>(done => { release = done; options.signal.addEventListener('abort', done, { once: true }) })
        yield { type: 'finish', reason: { kind: options.signal.aborted ? 'aborted' : 'stop' } }
      } else if (requests === 2) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '已完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    }, false)
    await ctx.plugin(AgentDefaultModelConfig, { provider: 'fixture', model: 'fixture' })
    const owner = await ctx.agents.create({ sessionId: 'mounted-owner' as any, meta: { cwd } })
    const history = await historyController(ctx)
    let route!: (req: any, res: any) => Promise<void>
    ctx.provide('webServer', { host: '127.0.0.1', port: 10259, register: (definition: any) => { route = definition.handler; return () => {} } })
    const mounted = await ctx.plugin(StrataGatePlugin, { database: f.database, namespaceMode: 'project', provider: 'fixture', model: 'fixture', blockTurnSize: 1 })
    expect(() => mounted.ctx.sessions).toThrow('without inject')
    expect(mounted.ctx.get('sessions')).toBeDefined()
    const request = async (action?: string, id?: string) => {
      let body = ''
      const res = { statusCode: 0, setHeader: () => {}, end: (text: string) => { body = text } }
      const url = `/api/stratagate/dreaming?namespace=${encodeURIComponent(namespace)}${action ? `&action=${action}` : ''}${id ? `&id=${id}` : ''}`
      await route({ method: action ? 'POST' : 'GET', url }, res)
      expect(res.statusCode).toBe(200)
      return JSON.parse(body)
    }
    await request('start')
    await vi.waitFor(async () => {
      const status = await request()
      if (status.run.status === 'paused') throw new Error(`Plugin-scoped Dreaming paused before dispatch: ${status.run.reason}`)
      expect(requests).toBe(1)
    })
    const { run } = await request()
    expect(run.status).toBe('running')
    await request('pause', run.id); release()
    await vi.waitFor(async () => expect((await request()).run.status).toBe('paused'))
    expect(await request('open-session', run.id)).toEqual({ sessionId: run.sessionId })
    const agent = ctx.agents.get(run.sessionId)!
    expect(await realpath(agent.session.header.cwd!)).toBe(await realpath(cwd))
    expect((await history.page({ address: { kind: 'session', sessionId: run.sessionId }, throughSeq: agent.session.seq - 1 }, new AbortController().signal)).records.length).toBeGreaterThan(0)
    finished = true
    await request('resume', run.id)
    await vi.waitFor(async () => expect((await request()).run.status).toBe('completed'))
    await ctx.agents.get(run.sessionId)!.whenIdle()
    await mounted.dispose()
    expect(ctx.agents.get(run.sessionId)).toBeUndefined()
    expect(await realpath((await ctx.sessionPersistence.stat(run.sessionId))!.header.cwd!)).toBe(await realpath(cwd))
    await owner.dispose()
  }, 20_000)

  it('reproduces session/not-found for a real stored Session without cwd', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const ctx = await nativeHost(runtime, f.directory, async function* () { yield* nativeCall('dreaming_finish', {}) })
    const history = await historyController(ctx)
    const handle = await ctx.agents.create({ sessionId: 'history-without-cwd' as any })
    expect(handle.agent.session.header.cwd).toBeUndefined()
    await ctx.sessions.flush(handle.agent.session)
    await expect(history.page({ address: { kind: 'session', sessionId: handle.agent.id }, throughSeq: -1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'session/not-found' })
    await handle.dispose()
  })

  it.each(['live', 'stored'] as const)('uses the correct %s project cwd and serves real Dreaming history while running and after shutdown', async mode => {
    const cwd = await mkdtemp(join(tmpdir(), 'dreaming-history-workspace-'))
    cleanups.push(() => rm(cwd, { recursive: true, force: true }))
    const namespace = 'dsh:project:' + createHash('sha256').update(cwd.replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 20)
    const f = await fixture(1, undefined, namespace)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const requestStarted = vi.fn()
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      requestStarted()
      await new Promise<void>(done => { if (options.signal.aborted) done(); else options.signal.addEventListener('abort', done, { once: true }) })
      yield { type: 'finish', reason: { kind: 'aborted' } }
    })
    const history = await historyController(ctx)
    ctx.sessions.create('unrelated-project' as any, { meta: { cwd: resolve('release-candidates', 'different-workspace') } })
    const source = await ctx.agents.create({ sessionId: 'project-owner' as any, meta: { cwd } })
    await ctx.sessions.flush(source.agent.session)
    if (mode === 'stored') await source.dispose()
    await runtime.adminDreamingControl(namespace, 'start')
    await vi.waitFor(() => expect(requestStarted).toHaveBeenCalled())
    const run = (await runtime.adminDreamingStatus(namespace) as any).run
    const agent = ctx.agents.get(run.sessionId)!
    expect(agent.session.header.cwd).toBe(cwd)
    expect(await runtime.adminDreamingSession(namespace, run.id)).toEqual({ sessionId: run.sessionId })
    const page = await history.page({ address: { kind: 'session', sessionId: run.sessionId }, throughSeq: agent.session.seq - 1 }, new AbortController().signal)
    expect(JSON.stringify(page.records)).toContain('currentDirectoryTask')
    await runtime.close()
    expect(ctx.agents.get(run.sessionId)).toBeUndefined()
    const cold = await history.page({ address: { kind: 'session', sessionId: run.sessionId }, throughSeq: -1 }, new AbortController().signal)
    expect(cold).toHaveProperty('records')
    expect((await ctx.sessionPersistence.stat(run.sessionId))?.header.cwd).toBe(cwd)
    if (mode === 'live') await source.dispose()
  })

  it('allows memory-only Dreaming with a neutral host cwd and no local file tools when the project directory is missing', async () => {
    const f = await fixture(1, undefined, 'dsh:project:orphan-workspace')
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let seenTools: string[] = []
    let calls = 0
    const stream = vi.fn(async function* (options: { tools?: Array<{ name: string }> }) {
      seenTools = (options.tools ?? []).map(tool => tool.name)
      if (++calls === 1) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '仅基于记忆库整理完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    const ctx = await nativeHost(runtime, f.directory, stream)
    const started = await runtime.adminDreamingControl(f.namespace, 'start') as any
    expect(started.workspaceAvailable).toBe(true)
    expect(started.workspaceUnavailableReason).toContain('不读取本地代码')
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus(f.namespace) as any).run?.status).toBe('completed'))
    expect(stream).toHaveBeenCalled()
    expect(seenTools.some(name => ['read', 'glob', 'grep', 'dreaming_workspace'].includes(name))).toBe(false)
    const sessionId = (await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId
    expect((await ctx.sessionPersistence.stat(sessionId))?.header.cwd).toBeTruthy()
  })

  it('explains why an old cwd-less Dreaming cannot be opened without rewriting its immutable history', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const ctx = await nativeHost(runtime, f.directory, async function* () { yield* nativeCall('dreaming_finish', {}) })
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old-host' })
    const sessionId = `stratagate-dreaming:${run.id}`
    run = await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId })
    const old = await ctx.agents.create({ sessionId: sessionId as any })
    await ctx.sessions.flush(old.agent.session)
    const before = old.agent.session.snapshotEvents()
    const host = new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: 'fixture', maxTokens: 32768 }))
    cleanups.push(() => host.close())
    await expect(host.open(f.namespace, run)).rejects.toThrow('宿主会话记录已不存在或已被清理')
    await expect(host.run(f.namespace, run, new AbortController().signal)).rejects.toThrow('旧 Dreaming 会话缺少工作区路径')
    expect(old.agent.session.snapshotEvents()).toEqual(before)
    expect((await ctx.sessionPersistence.stat(sessionId as any))?.header.cwd).toBeUndefined()
    await old.dispose()
  })

  it('bounds native searches even when every query differs and succeeds without new evidence', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let calls = 0
    await nativeHost(runtime, f.directory, async function* () {
      yield* nativeCall('dreaming_search', { kind: 'events', query: `never-matches-${++calls}` }, `call-${calls}`)
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0, calls: 12 } }), { timeout: 3000 })
    expect(calls).toBe(12)
    await runtime.close()
    const reopened = await f.reopen()
    expect(reopened.exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ status: 'paused', idleCalls: 12 })
  })

  it('accounts actual native request input including task, system prompt and JSON tool schemas', async () => {
    const f = await fixture(1)
    await seedQuotes(f, '证据'.repeat(4000))
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    runtime.updatePersistentProfile('preferredLanguage', '简体中文', 'user_explicit')
    runtime.updatePersistentProfile('standingInstructions', '整理目录时保留来源和不确定性。 {{foo}}', 'user_explicit')
    const observed: Array<{ expected: number; consumed: number; hasTask: boolean; hasPolicy: boolean; hasProfile: boolean }> = []
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      const status = await runtime.adminDreamingStatus(f.namespace) as any
      const text = JSON.stringify(options.messages)
      observed.push({ expected: estimateTokens(JSON.stringify({ messages: options.messages, tools: options.tools ?? [] })),
        consumed: status.run.estimatedTokens, hasTask: text.includes('currentDirectoryTask'), hasPolicy: text.includes('directory-maintenance Agent'),
        hasProfile: text.includes('Preferred answer language: 简体中文') && text.includes('整理目录时保留来源和不确定性。 {{foo}}') })
      if (observed.length === 1) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(observed).toHaveLength(2))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(observed[0]).toMatchObject({ hasTask: true, hasPolicy: true, hasProfile: true })
    expect(observed[0]!.consumed).toBe(observed[0]!.expected)
    expect(observed[0]!.expected).toBeGreaterThan(8000)
    const final = (await runtime.adminDreamingStatus(f.namespace) as any).run
    expect(final.estimatedTokens).toBeGreaterThanOrEqual(observed.reduce((sum, entry) => sum + entry.expected, 0))
    expect(final.status).toBe('completed')
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming?.leaseUntil).toBeNull()
  })

  it.each(['empty', 'placeholder', 'text'] as const)('bounds consecutive %s continuations using the persisted counter', async mode => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let dispatched = 0
    let expectedTokens = 0
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      dispatched++
      expectedTokens += estimateTokens(JSON.stringify({ messages: options.messages, tools: options.tools ?? [] }))
      const text = mode === 'empty' ? '' : mode === 'placeholder' ? '(empty)' : `继续思考 ${dispatched}`
      expectedTokens += estimateTokens(text)
      if (text) yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const errors: string[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(String(error)) })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0 } }))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(errors).toEqual([])
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.calls).toBe(3)
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.estimatedTokens).toBe(expectedTokens)
    expect(dispatched).toBe(3)
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ idleCalls: 0, idleModelSteps: 3, reason: expect.stringContaining('连续 3 次') })
    const stopped = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await vi.waitFor(() => expect(ctx.agents.get(stopped.sessionId)?.session.snapshotEvents()
      .some(e => e.type === 'user/message' && JSON.stringify(e.data).includes('Dreaming 已暂停'))).toBe(true))
  })

  it('recovers empty and short replies across batches and runs through all pending work in one turn', async () => {
    const f = await fixture(80)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const attempts = new Map<number, number>()
    let summaries = 0
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
      if (status.status === 'completed') {
        summaries++
        yield { type: 'text-delta', index: 0, text: '整轮已完成。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const task = directoryTask(options)
      const batch = task.completedBatches
      expect(batch).toBe(status.completed)
      const attempt = (attempts.get(batch) ?? 0) + 1
      attempts.set(batch, attempt)
      if (batch > 0 && attempt === 1) expect(JSON.stringify(options.messages)).toContain(`待处理的第 ${batch + 1}/`)
      if (attempt <= 2) {
        // Both the provider placeholder seen in production and a valid short
        // explanation may precede actual action. Neither completes a batch.
        if (attempt === 1) yield { type: 'text-delta', index: 0, text: '(empty)' }
        else yield { type: 'text-delta', index: 0, text: '继续检查当前批次。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else if (batch === 1 && attempt === 3) {
        yield* nativeCall('dreaming_directory', { operations: [{ kind: 'append-overview', title: '开发', entries: [
          { kind: 'experience', text: '检查完来源后保留这条经验。', sourceEventIds: [task.events[0].id] },
        ] }] }, 'saved-once')
      } else if (batch === 1 && attempt === 4) {
        expect(options.messages.some((message: any) => message.role === 'tool' && message.content.some((block: any) => {
          try { return JSON.parse(block.text).saved === true } catch { return false }
        }))).toBe(true)
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else yield* nativeCall('dreaming_finish', { summary: '本批已检查完毕。' }, `finish-${batch}`)
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', completed: 4, total: 4 } }), { timeout: 7000 })
    const run = (await runtime.adminDreamingStatus(f.namespace) as any).run
    const agent = ctx.agents.get(run.sessionId)!
    await agent.whenIdle()
    expect([...attempts.values()]).toEqual([3, 5, 3, 3])
    expect(summaries).toBe(1)
    expect(agent.session.snapshotEvents().filter(e => e.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().some(e => e.type === 'user/message' && JSON.stringify(e.data).includes('Dreaming 已暂停'))).toBe(false)
    const persisted = await f.reopen()
    expect(persisted.exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ cursor: 4, status: 'completed', changedBatches: 1 })
    expect(persisted.getMemoryTopic(f.topicId)?.overview.filter(entry => entry.text === '检查完来源后保留这条经验。')).toHaveLength(1)
  })

  it('does not send a recovery request when the user pauses after an empty response', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      requests++
      yield { type: 'text-delta', index: 0, text: '(empty)' }
      const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
      await runtime.adminDreamingControl(f.namespace, 'pause', status.id)
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused' } }))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(requests).toBe(1)
  })

  it('uses the host output setting and allows long output to reach a native tool call', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let dispatched = 0, aborted = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      dispatched++
      expect(options.maxTokens).toBe(65_536)
      if (dispatched === 1) {
        const text = '核对后的整理说明。'.repeat(4000)
        expect(estimateTokens(text)).toBeGreaterThan(32_768)
        yield { type: 'text-delta', index: 0, text }
        aborted = options.signal.aborted
        for (const chunk of nativeCall('dreaming_finish', {})) yield chunk.type === 'tool-call-delta' ? { ...chunk, index: 1 } : chunk
      } else {
        yield { type: 'text-delta', index: 0, text: '已检查完毕，无需修改。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })
    ctx.on('agent/request', async (_payload, next) => ({ ...await next(), maxTokens: 65_536 }))
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => {
      const status = await runtime.adminDreamingStatus(f.namespace)
      expect(status, JSON.stringify(status)).toMatchObject({ run: { status: 'completed', completed: 1 } })
    })
    const run = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await ctx.agents.get(run.sessionId)!.whenIdle()
    expect(dispatched).toBe(2)
    expect(aborted).toBe(false)
    expect(run.calls).toBe(2)
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ status: 'completed', cursor: 1, changedBatches: 0 })
  })

  it('reads more than six directory pages, persists coverage across resume, and completes in the same session', async () => {
    const f = await fixture(1)
    await seedOverview(f, 52)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0, finished = false
    const seen: number[] = []
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      requests++
      if (finished) { yield { type: 'text-delta', index: 0, text: '全部检查完毕，无需修改。' }; yield { type: 'finish', reason: { kind: 'stop' } }; return }
      const task = directoryTask(options)
      const pages = options.messages.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content.flatMap((b: any) => {
        try { const result = JSON.parse(b.text); return result.overview ? [result.overview] : [] } catch { return [] }
      }))
      const offset = pages.length ? pages.at(-1).nextOffset : task.directoryReadProgress.overview.nextUnreadOffset
      if (offset === null) { finished = true; yield* nativeCall('dreaming_finish', {}); return }
      seen.push(offset)
      if (seen.length === 4) {
        const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
        await runtime.adminDreamingControl(f.namespace, 'pause', status.id)
        yield { type: 'text-delta', index: 0, text: '先暂停，等待继续。' }
      }
      else yield* nativeCall('memory_expand_topic', { id: f.topicId, offset, limit: 5 })
      if (seen.length === 4) yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0 } }))
    const first = (await runtime.adminDreamingStatus(f.namespace) as any).run
    const persisted = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
    const progress = (dreamingPayload(await f.reopen(), persisted) as any).directoryReadProgress.overview
    expect(progress).toMatchObject({ readCount: 15, nextUnreadOffset: 15 })
    await ctx.agents.get(first.sessionId)!.whenIdle()
    await seedLegacyTokenLimit(f)
    await runtime.adminDreamingControl(f.namespace, 'resume', first.id)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', completed: 1, sessionId: first.sessionId } }), { timeout: 7000 })
    await ctx.agents.get(first.sessionId)!.whenIdle()
    expect(seen).toEqual([0, 5, 10, 15, 15, 20, 25, 30, 35, 40, 45, 50])
    const agent = ctx.agents.get(first.sessionId)!
    expect(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && JSON.stringify(e.data).includes('currentDirectoryTask'))).toHaveLength(2)
    expect(agent.session.snapshotEvents().some(e => typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace')).toBe(false)
    const final = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
    expect(final.status).toBe('completed')
    expect(final.tokenLimit).toBeNull()
    expect(final.idleCalls).toBe(0)
    expect(final.directoryReads?.[JSON.stringify([f.topicId, 'overview'])]?.indices).toHaveLength(52)
  })

  it('allows eleven unproductive reads across reopen, resets on fresh content and pauses on the twelfth', async () => {
    const f = await fixture(1)
    await seedOverview(f, 52)
    let memory = f.memory
    let run = await memory.dreaming({ kind: 'start', owner: 'idle-limit' })
    run = await memory.dreaming({ kind: 'prepare', ...claim(run) })
    const readPage = async (offset: number) => {
      const action = { tool: 'memory_expand_topic', args: { id: f.topicId, offset, limit: 20 } }
      const read = await dreamingTool(memory, run, action)
      run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    }
    await readPage(0)
    for (let count = 1; count <= 11; count++) {
      await readPage(0)
      expect(run).toMatchObject({ status: 'running', idleCalls: count })
      if (count === 6) memory = await f.reopen()
    }
    await readPage(20)
    expect(run).toMatchObject({ status: 'running', idleCalls: 0 })
    for (let count = 1; count <= 11; count++) {
      await readPage(20)
      expect(run).toMatchObject({ status: 'running', idleCalls: count })
    }
    await readPage(20)
    expect(run).toMatchObject({ status: 'paused', idleCalls: 12, reason: '连续调用没有有效进展，断点已保存' })
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ status: 'paused', idleCalls: 12 })
  })

  it('retains all relevant overview, earlier source pages and working conclusions in the native conversation', async () => {
    const f = await fixture(1, '早期来源标记。' + '原始来源正文。'.repeat(4000))
    await seedOverview(f, 84, '这是已有事实的来源说明。'.repeat(12))
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0
    const conclusion = '已核对旧总览第83条，本批事实已有覆盖，无需重复追加。'
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      requests++
      const task = directoryTask(options)
      expect(task.currentTopic.existingOverview.items).toHaveLength(84)
      expect(task.currentTopic.existingOverview.omittedOffsets).toEqual([])
      expect(estimateTokens(JSON.stringify(task.currentTopic.existingOverview.items))).toBeGreaterThan(4000)
      if (requests === 1) {
        yield { type: 'text-delta', index: 0, text: conclusion }
        for (const chunk of nativeCall('dreaming_read', { kind: 'block', id: f.block.id, level: 5, offset: 0, limit: 12000 })) yield chunk.type === 'tool-call-delta' ? { ...chunk, index: 1 } : chunk
      } else if (requests === 2) {
        expect(JSON.stringify(options.messages)).toContain(conclusion)
        yield* nativeCall('dreaming_read', { kind: 'block', id: f.block.id, level: 5, offset: 12000, limit: 12000 }, 'next-source-page')
      } else if (requests === 3) {
        const text = JSON.stringify(options.messages)
        expect(text).toContain(conclusion)
        expect(text).toContain('早期来源标记')
        const results = options.messages.filter((m: any) => m.role === 'tool')
        expect(results).toHaveLength(2)
        expect(estimateTokens(JSON.stringify(results))).toBeGreaterThan(6000)
        expect(text).not.toContain('checkpointed')
        yield* nativeCall('dreaming_finish', { summary: '已有总览覆盖，无需重复追加。' })
      } else {
        yield { type: 'text-delta', index: 0, text: '检查完毕，无需修改。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', changedBatches: 0 } }), { timeout: 5000 })
    const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
    const agent = ctx.agents.get(status.sessionId)!
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    expect(events.filter(e => e.type === 'user/message' && JSON.stringify(e.data).includes('currentDirectoryTask'))).toHaveLength(1)
    expect(events.some(e => typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace')).toBe(false)
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.overview).toHaveLength(84)
  })

  it.each(['pressure', 'overflow'] as const)('lets native Harness compaction preserve findings and resume after %s', async mode => {
    const f = await fixture(1, '供宿主压缩的来源正文。'.repeat(1800))
    await seedOverview(f, 84, '已有来源与待核对内容。'.repeat(20))
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0, summaries = 0
    const errors: string[] = [], summaryObservations: unknown[] = []
    const checkpoint = '宿主摘要：目录开发小节已有84条总览，当前批待完成；核对结论沿用最近对话。'
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (options.purpose === 'compaction') {
        summaries++
        const before = (await runtime.adminDreamingStatus(f.namespace) as any).run
        summaryObservations.push({ calls: before.calls, hasConclusion: JSON.stringify(options.messages).includes('当前批次已核对，不应重复写入。') })
        expect(before.calls).toBe(mode === 'pressure' ? 1 : 2)
        // The host summarizes the older task while retaining the recent
        // assistant/tool pair verbatim. Its prefix need not contain that pair.
        expect(JSON.stringify(options.messages)).toContain('currentDirectoryTask')
        expect(JSON.stringify(options.messages)).toContain('有来源的总览 83')
        yield { type: 'text-delta', index: 0, text: checkpoint }
        yield { type: 'finish', reason: { kind: 'stop' } }
        expect((await runtime.adminDreamingStatus(f.namespace) as any).run.calls).toBe(before.calls)
        return
      }
      requests++
      if (requests === 1) {
        yield { type: 'text-delta', index: 0, text: '当前批次已核对，不应重复写入。' }
        for (const chunk of nativeCall('dreaming_read', { kind: 'block', id: f.block.id, level: 5, offset: 0, limit: 12000 })) yield chunk.type === 'tool-call-delta' ? { ...chunk, index: 1 } : chunk
      } else if (mode === 'overflow' && requests === 2) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'fixture context overflow' } } }
      } else if (requests === (mode === 'pressure' ? 2 : 3)) {
        expect(summaries).toBe(1)
        expect(JSON.stringify(options.messages)).toContain(checkpoint)
        expect(JSON.stringify(options.messages)).toContain('当前批次已核对，不应重复写入。')
        yield* nativeCall('dreaming_finish', { summary: '沿用宿主摘要中的覆盖判断，无需修改。' })
      } else {
        yield { type: 'text-delta', index: 0, text: '整理检查完成。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })
    ctx.on('agent/error', ({ error }) => { errors.push(String(error)) })
    await ctx.plugin(TokenMeter)
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({ context: { contextWindow: mode === 'pressure' ? 30000 : 256000 }, defaultMaxTokens: 2048 } as any)
    await ctx.plugin(BasicCompaction, { thresholdRatio: .4, headroomTokens: 1024, maxTokens: 2048, retainTokens: 1024 })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => {
      const status = await runtime.adminDreamingStatus(f.namespace)
      expect(status, JSON.stringify({ status, requests, summaries, errors, summaryObservations })).toMatchObject({ run: { status: 'completed', changedBatches: 0 } })
    }, { timeout: 7000 })
    const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
    const agent = ctx.agents.get(status.sessionId)!
    await agent.whenIdle()
    expect(summaries).toBe(1)
    expect(status.calls).toBe(requests)
    expect(agent.session.snapshotEvents().filter(e => e.type === 'compaction/summary')).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(e => typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace').every(e => e.type === 'user/message' && !JSON.stringify(e.data).includes('plugin:stratagate-memory'))).toBe(true)
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ status: 'completed', cursor: 1, changedBatches: 0 })
  })

  it('rejects forged directory progress and repeated or overlapping pages after a SQLite reopen', async () => {
    const f = await fixture(1)
    await seedOverview(f, 52)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const action = { tool: 'memory_expand_topic', args: { id: f.topicId, offset: 0, limit: 20 } }
    const read = await dreamingTool(f.memory, run, action)
    run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(0)
    const reopened = await f.reopen()
    const overlap = { tool: action.tool, args: { id: f.topicId, offset: 10, limit: 20 } }
    const overlapped = await dreamingTool(reopened, run, overlap)
    run = await reopened.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...overlap, result: overlapped.result }, estimatedTokens: 0 })
    expect(run.directoryReads?.[JSON.stringify([f.topicId, 'overview'])]?.indices).toHaveLength(30)
    const forged = structuredClone(read.result) as any
    forged.overview.items[0].text = '伪造的内容'
    run = await reopened.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: forged }, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(1)
    for (let i = 0; i < 11; i++) run = await reopened.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    expect(run).toMatchObject({ status: 'paused', idleCalls: 12 })
  })

  it('counts new topic-list pages as progress across reopen, but not changed queries that repeat known items', async () => {
    const f = await fixture(1)
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const snapshot = f.memory.exportSnapshot()
    const base = snapshot.memoryTopicState!.topics[0]!
    snapshot.memoryTopicState!.topics = Array.from({ length: 8 }, (_, i) => ({ ...structuredClone(base), id: `${base.id}-${i}`, title: `项目 ${i}` }))
    const db = new SqliteStorage({ filename: f.database })
    try { await db.save(f.namespace, snapshot, f.memory.storageRevision) } finally { db.close() }
    await f.memory.reloadFromStorage()
    let memory = f.memory
    let run = await memory.dreaming({ kind: 'start', owner: 'a' })
    run = await memory.dreaming({ kind: 'prepare', ...claim(run) })
    for (let offset = 0; offset < 8; offset++) {
      const action = { tool: 'memory_list_topics', args: { offset, limit: 1 } }
      const read = await dreamingTool(memory, run, action)
      run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
      expect(run).toMatchObject({ status: 'running', idleCalls: 0 })
      memory = await f.reopen()
    }
    expect(Object.keys(run.directoryReads!)).toHaveLength(8)
    const forged = { tool: 'memory_list_topics', args: { offset: 0 }, result: { offset: 0,
      topics: [{ id: base.id + '-0', title: '伪造新标题', description: base.description, sourceEventCount: 1 }] } }
    run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: forged, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(1)
    for (let i = 0; i < 11; i++) {
      const action = { tool: 'memory_list_topics', args: { query: `项目 ${i}`, offset: 0, limit: 20 } }
      const read = await dreamingTool(memory, run, action)
      run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    }
    expect(run).toMatchObject({ status: 'paused', idleCalls: 12 })
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming).toMatchObject({ status: 'paused', idleCalls: 12 })
  })

  it('rejects the real malformed nested write through native schemas and lets the Agent correct it', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      requests++
      if (requests === 1) {
        const schema = options.tools.find((t: any) => t.name === 'dreaming_directory').parameters.properties.operations.items
        expect(schema.oneOf.every((branch: any) => branch.required.includes('kind'))).toBe(true)
        yield* nativeCall('dreaming_directory', { operations: [{ operations: [{ title: '开发', entries: [] }] }] }, 'malformed')
      } else if (requests === 2) {
        expect(options.messages.some((m: any) => m.role === 'tool' && m.isError && JSON.stringify(m.content).match(/kind|operations/))).toBe(true)
        yield* nativeCall('memory_expand_topic', { id: f.topicId })
      } else if (requests === 3) {
        expect(options.messages.filter((m: any) => m.role === 'tool' && m.isError)).toHaveLength(1)
        expect(JSON.stringify(options.messages)).not.toContain('validationErrors')
        yield* nativeCall('dreaming_directory', { operations: [{ kind: 'append-overview', title: '开发', entries: [{ kind: 'experience', text: '保留明确来源。', sourceEventIds: [f.events[0]!.id] }] }] }, 'corrected')
      } else if (requests === 4) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '已补充一段有来源的经验。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', changedBatches: 1 } }))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(requests).toBe(5)
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.overview.some(entry => entry.kind === 'experience')).toBe(true)
  })

  it('preserves a failed write proposal beyond the recent tool window', async () => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'fixture' })
    const bad = { tool: 'dreaming_directory', args: { operations: [{ operations: [] }] } }
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...bad, result: { error: 'Each operations item must directly contain kind' } }, estimatedTokens: 0 })
    for (let offset = 0; offset < 13; offset++) {
      // Genuine new source pages keep the run live while older trace rows drop.
      const action = { tool: 'dreaming_read', args: { kind: 'block', id: f.block.id, offset, limit: 1 } }
      const read = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    }
    expect(run.trace.every(t => t.tool !== 'dreaming_directory')).toBe(true)
    expect((dreamingPayload(f.memory, run) as any).lastWriteFailure).toMatchObject({ args: bad.args, error: expect.stringContaining('kind') })
  })

  for (const mode of ['long-text', 'textual-tool'] as const) it(`allows ${mode} before a native tool call`, async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0, aborted = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      requests++
      if (requests === 1) {
        const text = mode === 'long-text' ? '整理说明。'.repeat(700) : '\n<invoke name="dreaming_directory">' + '整理说明。'.repeat(700)
        expect(estimateTokens(text)).toBeGreaterThan(2048)
        yield { type: 'text-delta', index: 0, text }
        aborted = options.signal.aborted
        if (aborted) return
        yield* nativeCall('dreaming_directory', { operations: [{ kind: 'append-overview', title: '开发', entries: [{ kind: 'experience', text: '保留有来源的经验。', sourceEventIds: [f.events[0]!.id] }] }] }, 'call', 1)
      } else if (requests === 2) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '整理完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', changedBatches: 1 } }))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(requests).toBe(3)
    expect(aborted).toBe(false)
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.overview.some(entry => entry.text === '保留有来源的经验。')).toBe(true)
  })

  it('allows a bounded host retry and pauses after the host declines further recovery', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      requests++
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'fixture error' } } }
    })
    let recoveries = 0
    ctx.on('agent/request-error', async () => ++recoveries === 1 ? { kind: 'retry' } : undefined)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', reason: expect.stringContaining('宿主未能恢复') } }))
    expect(requests).toBe(2)
    expect(recoveries).toBe(2)
  })

  it('delegates successful 0.4 request finishes and preserves the host retry action', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let ctx: Context, requests = 0, delegated = 0
    const beforeResend = async () => {}
    ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (++requests === 1) {
        const agent = ctx.agents.get(options.sessionId)!
        for (const kind of ['stop', 'tool-calls', 'max-tokens']) {
          const result = await (ctx.waterfall as any)('agent/request-finish', { agent, attemptId: kind, reason: { kind } }, async () => { delegated++; return undefined })
          expect(result).toBeUndefined()
        }
        const retry = { kind: 'retry', beforeResend }
        const result = await (ctx.waterfall as any)('agent/request-finish', { agent, attemptId: 'retry', reason: { kind: 'error', failure: { message: 'retryable' } } }, async () => { delegated++; return retry })
        expect(result).toBe(retry)
        yield* nativeCall('dreaming_finish', {})
      } else {
        yield { type: 'text-delta', index: 0, text: '完成。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed' } }))
    expect(delegated).toBe(4)
  })

  it.each(['error', 'aborted'])('pauses once after a final 0.4 %s finish', async kind => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let ctx: Context, delegated = 0
    ctx = await nativeHost(runtime, f.directory, async function* (options) {
      const agent = ctx.agents.get(options.sessionId)!
      const payload = { agent, attemptId: 'same-attempt', reason: { kind, failure: { message: 'fixture failure' } } }
      await Promise.all([0, 1].map(() => (ctx.waterfall as any)('agent/request-finish', payload, async () => { delegated++; return undefined })))
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', reason: expect.stringContaining('fixture failure') } }))
    expect(delegated).toBe(2)
  })

  it('allows reasoning and genuine directory arguments larger than the ordinary explanation boundary', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let requests = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      requests++
      if (requests === 1) {
        const reasoning = '内部模型数据。'.repeat(1600)
        expect(estimateTokens(reasoning)).toBeGreaterThan(8192)
        yield { type: 'reasoning-delta', index: 0, text: reasoning }
        const entries = Array.from({ length: 4 }, (_, i) => ({ kind: 'experience', text: `经验 ${i}：` + '有来源的说明。'.repeat(100), sourceEventIds: [f.events[0]!.id] }))
        const args = { operations: [{ kind: 'append-overview', title: '开发', entries }] }
        expect(estimateTokens(JSON.stringify(args))).toBeGreaterThan(2048)
        for (const chunk of nativeCall('dreaming_directory', args)) yield chunk.type === 'tool-call-delta' ? { ...chunk, index: 1 } : chunk
      } else if (requests === 2) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '已保存并完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', changedBatches: 1 } }))
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.overview).toHaveLength(4)
    expect(requests).toBe(3)
  })

  it('creates a fresh conversation for the next new Dreaming instead of carrying the prior transcript', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const counts = new Map<string, number>()
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      const id = String(options.sessionId), count = (counts.get(id) ?? 0) + 1
      counts.set(id, count)
      if (count === 1) { directoryTask(options); yield* nativeCall('dreaming_finish', {}) }
      else { yield { type: 'text-delta', index: 0, text: '本轮已完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed' } }))
    const first = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await ctx.agents.get(first.sessionId)!.whenIdle()
    const events = ctx.agents.get(first.sessionId)!.session.snapshotEvents()
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed' } }))
    const second = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await ctx.agents.get(second.sessionId)!.whenIdle()
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(second.id).not.toBe(first.id)
    expect(counts.size).toBe(2)
    expect(ctx.agents.get(first.sessionId)!.session.snapshotEvents()).toEqual(events)
  })

  it('dispatches a large injected batch and keeps usage accounting without a cumulative cap', async () => {
    const f = await fixture(1)
    await seedQuotes(f, '证据'.repeat(4000))
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const stream = vi.fn(async function* () { yield { type: 'text-delta', index: 0, text: '继续思考。' }; yield { type: 'finish', reason: { kind: 'stop' } } })
    await nativeHost(runtime, f.directory, stream)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0, calls: 3 } }))
    expect(stream).toHaveBeenCalledTimes(3)
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.estimatedTokens).toBeGreaterThan(5000)
  })

  it('allows long contiguous Block reads but does not count rereading a page as new progress', async () => {
    const f = await fixture(1, '原始来源'.repeat(4000))
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    let offset = 0, pages = 0
    for (;;) {
      const action = { tool: 'dreaming_read', args: { kind: 'block', id: f.block.id, level: 5, offset, limit: 1000 } }
      const read = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
      expect(run.idleCalls).toBe(0)
      pages++
      const page = read.result as { nextOffset: number | null }
      if (page.nextOffset === null) break
      offset = page.nextOffset
    }
    expect(pages).toBeGreaterThan(12)
    const action = { tool: 'dreaming_read', args: { kind: 'block', id: f.block.id, level: 5 } }
    for (let i = 0; i < 12; i++) {
      const read = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    }
    expect(run).toMatchObject({ status: 'paused', idleCalls: 12 })
  })

  it('reconstructs the same large Event across reordered fields and a SQLite restart', async () => {
    const f = await fixture(1)
    await seedQuotes(f, '分页证据'.repeat(6000))
    const event = f.memory.listAllEvents()[0]!
    const reordered = Object.fromEntries(Object.entries(event).reverse()) as typeof event
    reordered.temporal = Object.fromEntries(Object.entries(event.temporal).reverse()) as typeof event.temporal
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(event))
    expect(dreamingEventContent(reordered)).toBe(dreamingEventContent(event))
    expect(dreamingEventContentVersion(reordered)).toBe(dreamingEventContentVersion(event))
    let memory = f.memory
    let run = await memory.dreaming({ kind: 'start', owner: 'a' })
    run = await memory.dreaming({ kind: 'prepare', ...claim(run) })
    let offset = 0, stitched = ''
    for (;;) {
      const action = { tool: 'dreaming_read', args: { kind: 'event', id: event.id, offset, limit: 1000 } }
      const read = await dreamingTool(memory, run, action)
      const page = read.result as { content: string; nextOffset: number | null }
      stitched += page.content
      run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
      expect(run.idleCalls).toBe(0)
      if (offset === 0) { await memory.close(); memory = await f.reopen(); run = await memory.dreaming({ kind: 'prepare', ...claim(run) }) }
      if (page.nextOffset === null) break
      offset = page.nextOffset
    }
    expect(stitched).toBe(dreamingEventContent(event))
    expect(run.trace).toHaveLength(12)
    expect((await memory.dreaming({ kind: 'finish-unit', ...claim(run) })).status).toBe('completed')
  })

  it.each(['legacy-offset', 'content-changed'] as const)('restarts partial coverage when a %s checkpoint cannot identify the same content', async mode => {
    const f = await fixture(1)
    await seedQuotes(f, '来源'.repeat(10_000))
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const action = { tool: 'dreaming_read', args: { kind: 'event', id: f.events[0]!.id } }
    const read = await dreamingTool(f.memory, run, action)
    run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
    const snapshot = f.memory.exportSnapshot()
    if (mode === 'legacy-offset') delete snapshot.memoryTopicState!.dreaming!.readContentVersions
    else snapshot.events[0]!.updatedAt = '2026-10-14T12:00:00.000+08:00' // bookkeeping changes without changing semantic fingerprint
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const db = new SqliteStorage({ filename: f.database })
    try { await db.save(f.namespace, snapshot, f.memory.storageRevision) } finally { db.close() }
    await f.memory.reloadFromStorage()
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run.readOffsets[f.events[0]!.id]).toBe(0)
    expect(run.evidenceVersions).not.toHaveProperty(f.events[0]!.id)
    const payload = dreamingPayload(f.memory, run) as any
    expect(payload.events[0]).toMatchObject({ needsFullRead: true, nextReadOffset: 0, readComplete: false })
    await expect(f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })).rejects.toThrow('Read all')
  })

  it('rejects finishing unread or partially read large Events, including a forged last page', async () => {
    const f = await fixture(1)
    await seedQuotes(f, '证据'.repeat(15_000))
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await expect(f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })).rejects.toThrow('Read all')
    run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), evidenceIds: [f.events[0]!.id], estimatedTokens: 0,
      trace: { tool: 'dreaming_read', args: { kind: 'event', id: f.events[0]!.id }, result: { id: f.events[0]!.id, offset: 0, nextOffset: null } } })
    expect(run.evidenceVersions).not.toHaveProperty(f.events[0]!.id)
    let offset = 0
    for (;;) {
      const action = { tool: 'dreaming_read', args: { kind: 'event', id: f.events[0]!.id, offset } }
      const read = await dreamingTool(f.memory, run, action)
      const page = read.result as { nextOffset: number | null }
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 0 })
      if (page.nextOffset === null) break
      await expect(f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })).rejects.toThrow('Read all')
      offset = page.nextOffset
    }
    expect((await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })).status).toBe('completed')
  })

  it('pauses when an interrupted first startup left a bound but missing session', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const run = await f.memory.dreaming({ kind: 'start', owner: 'old-host' })
    await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId: `stratagate-dreaming:${run.id}` })
    await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: 'interrupted before native create' })
    let calls = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      if (++calls === 1) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    const create = vi.spyOn(ctx.agents, 'create')
    await runtime.adminDreamingControl(f.namespace, 'resume', run.id)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', sessionId: `stratagate-dreaming:${run.id}`, reason: expect.stringContaining('终止本轮后重新开始') } }))
    expect(create).not.toHaveBeenCalled()
    expect(calls).toBe(0)
  })

  it('reports missing host Agent capability as paused without falling back to an ordinary chat', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    runtime.setDreamingHost(new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: 'fixture', maxTokens: 32768 })), 'directory')
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', reason: expect.stringContaining('专属 Agent 会话接口') } }))
  })
  it('persists the real native conversation, preserves user directions, and resumes after host shutdown', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let calls = 0, entered = false
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      if (++calls === 1) { yield* nativeCall('dreaming_directory', { operations: [{ kind: 'rename-section', from: '开发', title: '协作' }] }); return }
      entered = true
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'finish', reason: { kind: 'aborted' } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(entered).toBe(true))
    const status = await runtime.adminDreamingStatus(f.namespace) as any
    const agent = ctx.agents.get(status.run.sessionId)!
    agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '只整理协作相关内容。' }] }))
    await runtime.close(); await ctx.fiber.dispose()
    await f.memory.reloadFromStorage()
    expect(f.memory.getMemoryTopic(f.topicId)?.sections?.[0]?.title).toBe('协作')
    expect(f.memory.exportSnapshot().memoryTopicState?.dreaming?.status).toBe('paused')
    const next = runtimeFor(f.database, async () => { throw new Error('legacy') })
    const requests: any[] = []
    const nextCtx = await nativeHost(next, f.directory, async function* (options) {
      requests.push(options)
      if (requests.length === 1) yield* nativeCall('dreaming_finish', { summary: '协作整理完成' })
      else { yield { type: 'text-delta', index: 0, text: '已完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await next.adminDreamingControl(f.namespace, 'resume', status.run.id)
    await vi.waitFor(async () => expect(await next.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', sessionId: status.run.sessionId } }), { timeout: 4000 })
    expect(JSON.stringify(requests[0].messages)).toContain('只整理协作相关内容')
    expect(nextCtx.agents.get(status.run.sessionId)).toBeDefined()
  })

  it('pauses a native step safely, resumes, then aborts an active native request on termination', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let entered = false, release!: () => void, aborted = false
    await nativeHost(runtime, f.directory, async function* (options) {
      entered = true
      await new Promise<void>(resolve => { release = resolve; options.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }) })
      if (!options.signal.aborted) yield* nativeCall('dreaming_directory', { operations: [{ kind: 'rename-chapter', title: '迟到改名' }] })
      else yield { type: 'finish', reason: { kind: 'aborted' } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(entered).toBe(true))
    const status = await runtime.adminDreamingStatus(f.namespace) as any
    await runtime.adminDreamingControl(f.namespace, 'pause', status.run.id)
    release()
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0 } }))
    await f.memory.reloadFromStorage()
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('项目')
    entered = false
    await runtime.adminDreamingControl(f.namespace, 'resume', status.run.id)
    await vi.waitFor(() => expect(entered).toBe(true))
    await runtime.adminDreamingControl(f.namespace, 'terminate', status.run.id)
    await vi.waitFor(() => expect(aborted).toBe(true))
    await f.memory.reloadFromStorage()
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('项目')
    expect(f.memory.exportSnapshot().memoryTopicState?.dreaming?.status).toBe('terminated')
  })
  it('runs scoped native DSH tools in a real session, completes pages, and fences ordinary tools', async () => {
    const f = await fixture(26)
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, { mode: 'native' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
    const ordinary = vi.fn(async () => 'must not run')
    ctx.tools.register(defineTool({ name: 'shell', description: 'unrelated host tool', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: ordinary }))
    const requests: any[] = [], events: any[] = [], dreamingSections: any[] = []
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembled = await next()
      dreamingSections.push(...assembled.sections.filter(section => section.name === 'stratagate:dreaming'))
      return assembled
    })
    let selectedModel = 'fixture'
    ctx.on('session/event', (_session, event) => { events.push(event) })
    ctx.on('llm/stream', async function* (options) {
      requests.push(options)
      const call = requests.length
      if (call === 1) {
        selectedModel = 'fast-memory'
        yield* nativeCall('shell', {}, 'denied-call')
      } else if (call <= 3) {
        yield { type: 'tool-call-delta', index: 0, id: `call-${call}`, name: 'dreaming_finish', argumentsDelta: '{"summary":"本批无需修改"}' } as any
        yield { type: 'finish', reason: { kind: 'tool-calls' } } as any
      } else {
        yield { type: 'text-delta', index: 0, text: '目录整理完成。' } as any
        yield { type: 'finish', reason: { kind: 'stop' } } as any
      }
    })
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy loop must not run') })
    runtime.setDreamingHost(new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: selectedModel, maxTokens: 32768 })), 'directory')
    cleanups.push(async () => { await runtime.close() })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', completed: 2 } }), { timeout: 4000 })
    await vi.waitFor(() => expect(requests).toHaveLength(4))
    expect(requests.map(request => request.model)).toEqual(['fixture', 'fast-memory', 'fast-memory', 'fast-memory'])
    expect(dreamingSections.length).toBeGreaterThan(0)
    expect(dreamingSections.every(section => section.order === 0)).toBe(true)
    if (['0.3.0-rc.1', '0.3.0-rc.3'].includes(process.env.DSH_VERSION ?? '') && process.env.DSH_ROOT) {
      const hostRequire = createRequire(join(process.env.DSH_ROOT, 'package.json'))
      const { snapshotJsonValue } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-util-values')).href)
      const section = dreamingSections[0]!
      const eventData = (order: unknown) => ({ turn: 1, step: 1, message: {
        role: 'system', content: [{ type: 'text', text: section.text }],
        source: { kind: 'system-prompt', sections: [{ name: section.name, order, state: 'active', contentIndex: 0 }] },
      } })
      expect(snapshotJsonValue(eventData(undefined))).toBeUndefined()
      expect(snapshotJsonValue(eventData(section.order))).toBeDefined()
    }
    expect(requests.every(request => request.provider === 'fixture')).toBe(true)
    const status = await runtime.adminDreamingStatus(f.namespace) as any
    expect(status.run.sessionId).toMatch(/^stratagate-dreaming:/)
    expect(await runtime.adminDreamingSession(f.namespace, status.run.id)).toEqual({ sessionId: status.run.sessionId })
    expect(requests.every(request => (request.tools ?? []).every((tool: any) => tool.name !== 'shell'))).toBe(true)
    expect(requests.at(-1)?.tools.some((tool: any) => tool.name === 'dreaming_finish')).toBe(true)
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(3)
    expect(JSON.stringify(events.filter(event => event.type === 'tool/result')[0])).toMatch(/denied|授权|restricted|not available|not found|unknown|不存在/i)
    expect(ordinary).not.toHaveBeenCalled()
    expect(runtime.isDreamingSession(ctx.agents.get(status.run.sessionId)!.session)).toBe(true)
  })
  it('reuses search/read without changing retrieval weight or Block decay state', async () => {
    const f = await fixture()
    const run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    const before = f.memory.exportSnapshot()
    const search = await dreamingTool(f.memory, run, { tool: 'dreaming_search', args: { kind: 'events', query: '目录' } })
    expect(search.result).not.toHaveProperty('batchId')
    const read = await dreamingTool(f.memory, run, { tool: 'dreaming_read', args: { kind: 'block', id: f.block.id, level: 5 } })
    expect(read.result).toMatchObject({ id: f.block.id })
    expect(f.memory.exportSnapshot()).toEqual(before)
  })

  it('commits a sourced experience and keeps all original Events unchanged after reopen', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const before = structuredClone(f.memory.listAllEvents())
    const oldKey = memoryTopicSectionNavigation(f.memory.getMemoryTopic(f.topicId)!)[0]!.key
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'rename-section', from: '开发', title: '协作方式' },
      { kind: 'set-overview', title: '协作方式', entries: [{ kind: 'experience', text: '整理目录时保留可追溯来源。', sourceEventIds: f.events.map(event => event.id) }] },
    ] })
    const reopened = await f.reopen()
    expect(reopened.getMemoryTopic(f.topicId)?.overview[0]).toMatchObject({ kind: 'experience', title: '协作方式' })
    expect(reopened.listAllEvents()).toEqual(before)
    expect(reopened.exportSnapshot().memoryTopicState?.dreaming?.changedBatches).toBe(1)
    expect(memoryTopicSectionNavigation(reopened.getMemoryTopic(f.topicId)!)[0]!.key).toBe(oldKey)
  })

  it('rejects a whole batch atomically when one operation uses unknown sources', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const before = f.memory.getMemoryTopic(f.topicId)
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'rename-chapter', title: '不应保存' },
      { kind: 'move-events', eventIds: ['fabricated'], title: '新小节' },
    ] })).rejects.toThrow('current batch')
    expect(f.memory.getMemoryTopic(f.topicId)).toEqual(before)
  })

  it('rejects no-op edits and title cycles instead of counting them as progress', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '项目' }] })).rejects.toThrow('previous state')
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '项目开发' }] })
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '项目' }] })).rejects.toThrow('previous state')
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('项目开发')
  })

  it('pauses a persisted batch after 64 successful writes and resets its window on resume and next batch', async () => {
    const f = await fixture(25)
    let memory = f.memory
    let run = await memory.dreaming({ kind: 'start', owner: 'a' })
    run = await memory.dreaming({ kind: 'prepare', ...claim(run) })
    for (let i = 1; i <= DREAMING_BATCH_WRITE_LIMIT; i++) {
      run = await memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: `成功改名 ${i}` }] })
      expect(run.status).toBe(i === DREAMING_BATCH_WRITE_LIMIT ? 'pausing' : 'running')
      run = await memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { tool: 'dreaming_directory', args: {}, result: { saved: true } }, estimatedTokens: 0 })
    }
    expect(run).toMatchObject({ status: 'paused', cursor: 0, changedBatches: 64 })
    expect(run.reason).toContain('64')
    await expect(memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '越过边界' }] })).rejects.toThrow('claim changed')
    await memory.close(); memory = await f.reopen()
    expect(memory.getMemoryTopic(f.topicId)?.title).toBe('成功改名 64')
    expect(memory.exportSnapshot().memoryTopicState?.dreaming?.status).toBe('paused')
    run = await memory.dreaming({ kind: 'resume', id: run.id, owner: 'b' })
    expect(run.batchWriteStart).toBe(64)
    run = await memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '用户继续后的改名' }] })
    expect(run).toMatchObject({ status: 'running', changedBatches: 65 })
    run = await memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    run = await memory.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run).toMatchObject({ status: 'running', cursor: 1, batchWriteStart: 65 })
    run = await memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '下一批改名' }] })
    expect(run).toMatchObject({ status: 'running', changedBatches: 66 })
    expect((await memory.dreaming({ kind: 'finish-unit', ...claim(run) })).status).toBe('completed')
  })

  it('reports the boundary write as saved and stops native model calls until explicit resume', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy') })
    let dispatched = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      yield* nativeCall('dreaming_directory', { operations: [{ kind: 'rename-chapter', title: `目录版本 ${++dispatched}` }] }, `write-${dispatched}`)
    })
    const results: any[] = []
    ctx.on('session/event', (_session, event) => { if (event.type === 'tool/result') results.push(event.data) })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', changedBatches: 64, calls: 64 } }), { timeout: 15000 })
    await ctx.agents.get((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId)!.whenIdle()
    expect(dispatched).toBe(DREAMING_BATCH_WRITE_LIMIT)
    const last = results.at(-1).message
    expect(last.isError).not.toBe(true)
    expect(JSON.parse(last.content.find((block: any) => block.type === 'text').text)).toEqual({ saved: true, changedBatches: 64 })
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.title).toBe('目录版本 64')
  }, 20_000)

  it('preserves merged section aliases and sourced experience through subsequent ordinary projection', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const oldKey = memoryTopicSectionNavigation(f.memory.getMemoryTopic(f.topicId)!)[0]!.key
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'move-events', eventIds: [f.events[1]!.id], title: '约定' }] })
    const secondKey = memoryTopicSectionNavigation(f.memory.getMemoryTopic(f.topicId)!).find(section => section.title === '约定')!.key
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [
      { kind: 'merge-sections', from: ['开发', '约定'], title: '协作' },
      { kind: 'set-overview', title: '协作', entries: [{ kind: 'experience', text: '目录整理保留来源。', sourceEventIds: f.events.map(event => event.id) }] },
    ] })
    const merged = f.memory.getMemoryTopic(f.topicId)!
    expect(merged.sectionAliases?.[secondKey]).toBe(oldKey)
    await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    const extra = await f.memory.addEvent({ title: '新增协作', summary: '用户确认继续保留来源。', sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id] })
    const job = (await f.memory.claimNextTopicProjection())!
    await f.memory.completeTopicProjection(job.jobId, { topics: [{ topicId: f.topicId, title: '项目', description: '项目资料', sourceEventIds: [extra.id], sections: [{ title: '协作', sourceEventIds: [extra.id] }], overview: [] }] })
    const after = f.memory.getMemoryTopic(f.topicId)!
    expect(after.overview[0]).toMatchObject({ kind: 'experience', text: '目录整理保留来源。' })
    expect(after.sectionAliases).toEqual(merged.sectionAliases)
    expect(memoryTopicSectionNavigation(after)[0]!.key).toBe(oldKey)
  })

  it('pauses at a checkpoint, resumes with a new epoch and rejects stale writes', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await f.memory.dreaming({ kind: 'pause', id: run.id })
    const paused = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { tool: 'dreaming_read', args: {}, result: {} }, estimatedTokens: 10 })
    expect(paused.status).toBe('paused')
    expect(paused.trace).toHaveLength(1)
    const next = await f.memory.dreaming({ kind: 'resume', id: run.id, owner: 'b' })
    expect(next.epoch).toBeGreaterThan(run.epoch)
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '旧结果' }] })).rejects.toThrow('claim changed')
  })

  it('termination fences another SQLite connection and preserves completed changes', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '已完成修改' }] })
    const other = await f.reopen()
    await other.dreaming({ kind: 'terminate', id: run.id })
    await f.memory.reloadFromStorage()
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '迟到结果' }] })).rejects.toThrow('claim changed')
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('已完成修改')
  })

  it('detects a concurrent directory edit and does not overwrite it', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const other = await f.reopen()
    // A native projection modifies the same chapter while Dreaming is outside a transaction.
    const storage = other.exportSnapshot()
    storage.memoryTopicState!.topics[0]!.title = '并发改名'
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const db = new SqliteStorage({ filename: f.database })
    try { await db.save(f.namespace, storage, other.storageRevision) } finally { db.close() }
    await f.memory.reloadFromStorage()
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '覆盖' }] })).rejects.toThrow('Directory changed')
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('并发改名')
  })

  it('splits growing history into context pages without a total model-call allowance', async () => {
    const f = await fixture(55)
    const run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    expect(run.units.length).toBeGreaterThan(2)
    expect(run.units.flatMap(unit => unit.eventIds)).toHaveLength(55)
    expect(run.tokenLimit).toBeNull()
    expect(dreamingPayload(f.memory, run)).toHaveProperty('totalBatches', run.units.length)
  })

  it('protects existing overview evidence from an empty or incomplete replacement', async () => {
    const f = await fixture()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'set-overview', title: '开发', entries: [{ kind: 'history', text: '目录保留来源。', sourceEventIds: f.events.map(event => event.id) }] }] })
    await expect(f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'set-overview', title: '开发', entries: [] }] })).rejects.toThrow('preserve existing overview evidence')
    expect(f.memory.getMemoryTopic(f.topicId)?.overview).toHaveLength(1)
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'append-overview', title: '开发', entries: [{ kind: 'experience', text: '可以分批补充有来源的新经验。', sourceEventIds: [f.events[0]!.id] }] }] })
    expect(f.memory.getMemoryTopic(f.topicId)?.overview).toHaveLength(2)
    expect(f.memory.getMemoryTopic(f.topicId)?.overview[0]?.kind).toBe('history')
  })

  it('accepts a large source only after contiguous read pages and persists that checkpoint', async () => {
    const f = await fixture(1)
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const db = new SqliteStorage({ filename: f.database })
    const snapshot = f.memory.exportSnapshot()
    snapshot.events[0]!.quotes = ['证据'.repeat(15_000)]
    // Changing the source invalidates derived language; seed a current valid directory for the page test.
    const { memoryTopicEventFingerprint } = await import('@diqier/stratagate')
    const fingerprint = memoryTopicEventFingerprint(snapshot.events[0]!)
    snapshot.memoryTopicState!.topics[0]!.sourceVersions[snapshot.events[0]!.id] = fingerprint
    snapshot.memoryTopicState!.topics[0]!.dependencyVersions![snapshot.events[0]!.id] = fingerprint
    snapshot.memoryTopicState!.projectedVersions[snapshot.events[0]!.id] = fingerprint
    try { await db.save(f.namespace, snapshot, f.memory.storageRevision) } finally { db.close() }
    await f.memory.reloadFromStorage()
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run.evidenceVersions).not.toHaveProperty(f.events[0]!.id)
    let offset = 0
    for (;;) {
      const action = { tool: 'dreaming_read', args: { kind: 'event', id: f.events[0]!.id, offset } }
      const read = await dreamingTool(f.memory, run, action)
      const result = read.result as { nextOffset: number | null }
      run = await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { ...action, result: read.result }, estimatedTokens: 100 })
      if (result.nextOffset === null) break
      offset = result.nextOffset
    }
    expect(run.evidenceVersions[f.events[0]!.id]).toBe(fingerprint)
    expect((await f.reopen()).exportSnapshot().memoryTopicState?.dreaming?.readOffsets[f.events[0]!.id]).toBe(-1)
  })
})

function runtimeFor(database: string, step: (payload: any) => Promise<any>, abortable = false, writeDailyLetter?: DshModelBridge['writeDailyLetter']) {
  const models = { isReady: () => false, onAdaptersUpdated: () => () => {}, dreamingStep: step,
    writeDailyLetter,
    runDetached: (_id: string, operation: () => Promise<unknown>, signal?: AbortSignal) => abortable
      ? Promise.race([operation(), new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('Interrupted')), { once: true }))]) : operation() } as unknown as DshModelBridge
  const runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
    blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
  cleanups.push(() => runtime.close())
  return runtime
}

describe('Dreaming Agent orchestration and admin API', () => {
  it('orders in-memory namespaces by the latest message, block or event activity', async () => {
    const runtime = runtimeFor(':memory:', async () => ({}))
    const internal = runtime as any
    internal.config.dailyNotesEnabled = false
    vi.spyOn(runtime, 'adminNamespaces').mockResolvedValue(['aaa-old', 'zzz-new'])
    vi.spyOn(runtime, 'adminReadModel').mockImplementation(async namespace => ({
      blocks: [], events: [], openTail: [{ createdAt: namespace === 'aaa-old' ? '2026-01-01T00:00:00Z' : '2026-02-01T00:00:00Z' }],
    } as any))
    expect(await internal.automaticDreamingNamespaces()).toEqual(['zzz-new', 'aaa-old'])
  })

  it('starts the most recently active workspace and pauses only that workspace when disabled', async () => {
    const old = await fixture(1, '旧空间', 'aaa-old')
    const recent = await StrataGate.open({ database: old.database, namespace: 'zzz-new', blockTurnSize: 1, disableElementProjection: true })
    cleanups.push(() => recent.close())
    await new Promise(resolve => setTimeout(resolve, 20))
    await recent.appendTurn({ user: '新空间最近活跃', assistant: '已记录。' })
    const runtime = runtimeFor(old.database, async () => ({}))
    const entered = vi.fn()
    await nativeHost(runtime, old.directory, async function* (options) {
      entered()
      await new Promise<void>(resolve => {
        if (options.signal.aborted) resolve()
        else options.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { type: 'finish', reason: { kind: 'aborted' } }
    }, true, 'memory')
    const internal = runtime as any
    const now = Date.now() + DREAMING_IDLE_TIME + 1000
    internal.lastMainActivity = now - DREAMING_IDLE_TIME
    await internal.checkAutomaticDreaming(now)
    await vi.waitFor(() => expect(entered).toHaveBeenCalled())
    expect((await runtime.adminDreamingStatus('zzz-new') as any).run.status).toBe('running')
    expect((await runtime.adminDreamingStatus('aaa-old') as any).run).toBeNull()
    await runtime.adminUpdateDreamingSettings('zzz-new', { workspaceAutoEnabled: false })
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus('zzz-new') as any).run).toMatchObject({ status: 'paused', pauseReason: 'auto_disabled' }))
    expect((await runtime.adminDreamingStatus('aaa-old') as any).settings.workspaceAutoEnabled).toBe(true)
  })

  it.each([
    ['budget', '今日已达上限', true],
    [undefined, '今日已达上限', true],
    ['user', '用户暂停', false], ['idle', '空闲不足', false],
    ['replan', '需要重新规划', false], ['archived', '会话已归档', false], ['blocked', '宿主阻断', false],
  ] as const)('automatically resumes only recoverable pause %s', async (pauseReason, reason, resumes) => {
    const runtime = runtimeFor(':memory:', async () => ({}))
    const internal = runtime as any
    internal.config.dailyNotesEnabled = false
    runtime.setDreamingHost({ run: async () => {}, open: async () => '', close: async () => {} }, 'memory')
    const paused = { id: 'paused', status: 'paused', scope: 'memory', trigger: 'automatic', reason, ...(!resumes ? { interrupted: true } : {}), ...(pauseReason ? { pauseReason } : {}) }
    vi.spyOn(runtime, 'adminTopicStateMeta').mockResolvedValue({ revision: 0, dreaming: paused } as any)
    vi.spyOn(internal, 'automaticDreamingNamespaces').mockResolvedValue(['workspace'])
    const dreaming = vi.fn(async () => ({ ...paused, status: 'running' }))
    vi.spyOn(internal, 'retryExternalImportWrite').mockImplementation(async (...args: unknown[]) => (args[1] as any)({ dreaming, canStartAutomaticMemoryDreaming: () => false }))
    const start = vi.spyOn(internal, 'startDreaming').mockImplementation(() => {})
    const now = Date.now() + DREAMING_IDLE_TIME + 1000
    internal.lastMainActivity = now - DREAMING_IDLE_TIME
    await internal.checkAutomaticDreaming(now)
    expect(dreaming).toHaveBeenCalledTimes(resumes ? 1 : 0)
    expect(start).toHaveBeenCalledTimes(resumes ? 1 : 0)
  })

  it('resumes a budget-paused automatic run after the daily limit is increased', async () => {
    const f = await fixture(1)
    let run = await f.memory.startMemoryDreaming('old', 'automatic', {})
    if (!run) throw new Error('expected Dreaming run')
    run = await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '今日已达上限', pauseReason: 'budget' })
    const runtime = runtimeFor(f.database, async () => ({}))
    const entered = vi.fn()
    await nativeHost(runtime, f.directory, async function* (options) {
      entered()
      await new Promise<void>(resolve => {
        if (options.signal.aborted) resolve()
        else options.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { type: 'finish', reason: { kind: 'aborted' } }
    }, true, 'memory')
    await runtime.adminUpdateDreamingSettings(f.namespace, { dailyTokenBudget: 100_000 })
    runtime.diagnostics.record({ namespace: f.namespace, stage: 'dreamingStep' }, { totalTokens: 120_000, modelCalls: 1 })
    const internal = runtime as any
    const now = Date.now()
    internal.lastMainActivity = now - DREAMING_IDLE_TIME
    await internal.checkAutomaticDreaming(now)
    expect(entered).not.toHaveBeenCalled()
    await runtime.adminUpdateDreamingSettings(f.namespace, { dailyTokenBudget: 10_000_000 })
    await internal.checkAutomaticDreaming(now + 60_001)
    await vi.waitFor(() => expect(entered).toHaveBeenCalled())
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run).toMatchObject({ id: run.id, status: 'running' })
  })

  it('skips an unavailable or archived workspace and schedules the next candidate', async () => {
    const runtime = runtimeFor(':memory:', async () => ({}))
    const internal = runtime as any
    internal.config.dailyNotesEnabled = false
    runtime.setDreamingHost({ run: async () => {}, open: async () => '', close: async () => {},
      checkWorkspace: async namespace => ({ available: namespace !== 'missing' }),
      isSessionArchived: id => id === 'archived-session' }, 'memory')
    vi.spyOn(internal, 'automaticDreamingNamespaces').mockResolvedValue(['missing', 'archived', 'valid'])
    vi.spyOn(runtime, 'adminTopicStateMeta').mockImplementation(async namespace => ({ revision: 0, ...(namespace === 'archived'
      ? { dreaming: { status: 'paused', scope: 'memory', sessionId: 'archived-session' } } : {}) } as any))
    const started = { id: 'new', status: 'running', trigger: 'automatic' }
    const startRun = vi.fn(async () => started)
    vi.spyOn(internal, 'retryExternalImportWrite').mockImplementation(async (...args: unknown[]) => (args[1] as any)({
      canStartAutomaticMemoryDreaming: () => true, startMemoryDreaming: startRun, recordDreamingFailedJobRecovery: () => {},
    }))
    vi.spyOn(internal, 'recoverFailedJobsForDreaming').mockResolvedValue({})
    const start = vi.spyOn(internal, 'startDreaming').mockImplementation(() => {})
    const now = Date.now() + DREAMING_IDLE_TIME + 1000
    internal.lastMainActivity = now - DREAMING_IDLE_TIME
    await internal.checkAutomaticDreaming(now)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith('valid', started)
  })

  it('does not resume an archived or unavailable session', async () => {
    const f = await fixture(1)
    let run = await f.memory.startMemoryDreaming('old', 'automatic', {})
    if (!run) throw new Error('expected Dreaming run')
    run = await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId: 'archived-session' })
    run = await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '暂停', pauseReason: 'user' })
    const runtime = runtimeFor(f.database, async () => ({}))
    const execute = vi.fn(async () => {})
    let archived = true
    runtime.setDreamingHost({ run: execute, open: async () => '', close: async () => {},
      isSessionArchived: () => archived, checkWorkspace: async () => ({ available: false }) }, 'memory')
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionArchived).toBe(true)
    expect((await runtime.adminDreamingControl(f.namespace, 'resume', run.id) as any).run).toMatchObject({ status: 'paused', pauseReason: 'archived' })
    archived = false
    await expect(runtime.adminDreamingControl(f.namespace, 'resume', run.id)).rejects.toThrow('工作区目录不存在')
    expect(execute).not.toHaveBeenCalled()
  })

  it('selects an existing cwd when an older candidate directory was deleted', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({}))
    const ctx = await nativeHost(runtime, f.directory, async function* () {}, false)
    const valid = join(f.directory, 'valid-workspace')
    await mkdir(valid)
    vi.spyOn(runtime, 'namespaceFor').mockReturnValue(f.namespace)
    vi.spyOn(runtime, 'isWorkspaceNamespace').mockReturnValue(true)
    ctx.sessions.create('old-project' as any, { meta: { cwd: join(f.directory, 'deleted-workspace') } })
    ctx.sessions.create('new-project' as any, { meta: { cwd: valid } })
    const host = new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: 'fixture' }))
    cleanups.push(() => host.close())
    expect(await host.checkWorkspace(f.namespace)).toMatchObject({ available: true, cwd: valid })
  })

  it.each(['live', 'stored'] as const)('opens a %s historical session after its workspace directory is deleted', async mode => {
    const f = await fixture(1, undefined, 'dsh:project:deleted-workspace')
    const runtime = runtimeFor(f.database, async () => ({}))
    const ctx = await nativeHost(runtime, f.directory, async function* () {}, false)
    const cwd = join(f.directory, 'removed-workspace')
    await mkdir(cwd)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old' })
    const sessionId = `stratagate-dreaming:${run.id}`
    run = await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId })
    const handle = await ctx.agents.create({ sessionId: sessionId as any, meta: { cwd } })
    await ctx.sessions.flush(handle.agent.session)
    if (mode === 'stored') await handle.dispose()
    await rm(cwd, { recursive: true, force: true })
    const host = new DshDreamingSessions(ctx, runtime, () => ({ provider: 'fixture', model: 'fixture' }))
    cleanups.push(() => host.close())
    expect(await host.open(f.namespace, run)).toBe(sessionId)
    if (mode === 'live') await handle.dispose()
  })

  it('gracefully handles termination with no workspace registry', async () => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old' })
    run = await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId: 'legacy-session' })
    run = await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '暂停' })
    const runtime = runtimeFor(f.database, async () => ({}))
    await nativeHost(runtime, f.directory, async function* () {})
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.sessionArchived).toBeUndefined()
    expect((await runtime.adminDreamingControl(f.namespace, 'terminate', run.id) as any).run.status).toBe('terminated')
  })

  it('archives a completed native session through the host registry', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({}))
    let calls = 0
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      if (++calls === 1) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    const archiveSession = vi.fn(async () => {})
    ctx.provide('workspaceRegistry' as any, { archivedSessionIds: [], archiveSession } as any)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus(f.namespace) as any).run.status).toBe('completed'))
    const sessionId = (await runtime.adminDreamingStatus(f.namespace) as any).run.sessionId
    await vi.waitFor(() => expect(archiveSession).toHaveBeenCalledWith(sessionId))
  })

  it.each([true, false])('records the host blocked turn with archived=%s', async archived => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({}))
    const ctx = await nativeHost(runtime, f.directory, async function* () { throw new Error('blocked before model') })
    const archivedSessionIds: string[] = []
    ctx.provide('workspaceRegistry' as any, { archivedSessionIds, archiveSession: async () => {} } as any)
    ctx.on('agent/created', async ({ agent }) => {
      if (archived && String(agent.id).startsWith('stratagate-dreaming:')) archivedSessionIds.push(String(agent.id))
    })
    ctx.on('agent/pre-step', async () => ({ kind: 'reject' }), { global: true })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect((await runtime.adminDreamingStatus(f.namespace) as any).run).toMatchObject({
      status: 'paused', pauseReason: archived ? 'archived' : 'blocked',
      reason: expect.stringContaining(archived ? '已归档' : '宿主阻止'),
    }))
  })

  it('archives a terminated run after an outstanding task settles without blocking termination', async () => {
    const f = await fixture(1)
    let run = await f.memory.startMemoryDreaming('old', 'automatic', {})
    if (!run) throw new Error('expected Dreaming run')
    run = await f.memory.dreaming({ kind: 'bind-session', ...claim(run), sessionId: 'session-to-archive' })
    const runtime = runtimeFor(f.database, async () => ({}))
    const archiveSession = vi.fn(async () => {})
    runtime.setDreamingHost({ run: async () => {}, open: async () => '', close: async () => {}, archiveSession }, 'memory')
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    ;(runtime as any).dreamingRuns.set(f.namespace, pending)
    try {
      await runtime.adminDreamingControl(f.namespace, 'terminate', run.id)
      expect(archiveSession).not.toHaveBeenCalled()
      release()
      await vi.waitFor(() => expect(archiveSession).toHaveBeenCalledWith('session-to-archive'))
    } finally { release(); (runtime as any).dreamingRuns.delete(f.namespace) }
  })
  it('persists a workspace switch independently and still permits manual runs', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }))
    const disabled = await runtime.adminUpdateDreamingSettings(f.namespace, { workspaceAutoEnabled: false }) as any
    expect(disabled.settings).toMatchObject({ autoEnabled: true, workspaceAutoEnabled: false, disabledNamespaces: [f.namespace] })
    expect(runtime.isWorkspaceAutoDreamingEnabled('another-workspace')).toBe(true)
    expect(runtime.dreamingAutoStopReason({ trigger: 'manual' }, f.namespace)).toBeNull()
    expect(runtime.dreamingAutoStopReason({ trigger: 'automatic' }, f.namespace)).toContain('本工作区已关闭')
    const enabled = await runtime.adminUpdateDreamingSettings(f.namespace, { workspaceAutoEnabled: true }) as any
    expect(enabled.settings).toMatchObject({ workspaceAutoEnabled: true, disabledNamespaces: [] })
  })

  it('rejects a missing workspace before creating a run', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }))
    const run = vi.fn(async () => {})
    runtime.setDreamingHost({ run, open: async () => '', close: async () => {},
      checkWorkspace: async () => ({ available: false, reason: '工作区目录不存在，无法整理。请先重新打开对应目录。' }) }, 'memory')
    await expect(runtime.adminDreamingControl(f.namespace, 'start')).rejects.toThrow('工作区目录不存在')
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })
  it.each(['native', 'detached'] as const)('starts the %s runner while the first chapter is still being projected', async mode => {
    const f = await fixture(0)
    const { job, event } = await pendingProjection(f)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const hostCalls = vi.fn()
    const runtime = runtimeFor(f.database, step)
    if (mode === 'native') await nativeHost(runtime, f.directory, async function* () {
      hostCalls()
      if (hostCalls.mock.calls.length === 1) yield* nativeCall('dreaming_finish', {})
      else { yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    expect(await runtime.adminDreamingControl(f.namespace, 'start')).toMatchObject({ run: {
      status: 'running', waitingForProjection: true, total: 0, calls: 0 } })
    expect(step).not.toHaveBeenCalled(); expect(hostCalls).not.toHaveBeenCalled()
    const other = await f.reopen()
    await other.completeTopicProjection(job.jobId, { topics: [{ title: '首次章节', description: '等待后生成', sourceEventIds: [event.id], overview: [] }] })
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: {
      status: 'completed', total: 1, completed: 1, waitingForProjection: false } }), { timeout: 4000 })
    expect(mode === 'native' ? hostCalls : step).toHaveBeenCalled()
  })
  it.each(['native', 'detached'] as const)('drains a preclaimed projection before the %s runner spends a model call and plans the resulting chapters', async mode => {
    const f = await fixture(1)
    const { job, event } = await pendingProjection(f)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const runtime = runtimeFor(f.database, step)
    const hostCalls = vi.fn()
    if (mode === 'native') await nativeHost(runtime, f.directory, async function* (options) {
      hostCalls()
      if (hostCalls.mock.calls.length <= 2) {
        const task = directoryTask(options)
        expect(task.totalBatches).toBe(2)
        yield* nativeCall('dreaming_finish', {})
      } else { yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: {
      status: 'running', waitingForProjection: true, calls: 0, activity: expect.stringContaining('等待当前后台目录整理') } }))
    expect(step).not.toHaveBeenCalled()
    expect(hostCalls).not.toHaveBeenCalled()
    const other = await f.reopen()
    expect(other.hasPendingTopicWork()).toBe(false)
    expect(await other.claimNextTopicProjection()).toBeNull()
    await (runtime as any).retryTopicWrite(f.namespace, other, () => other.completeTopicProjection(job.jobId, { topics: [{ title: '投影新增章节', description: '等待期间由既有投影生成',
      sourceEventIds: [event.id], sections: [{ title: '新小节', sourceEventIds: [event.id] }], overview: [] }] }))
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: {
      status: 'completed', waitingForProjection: false, completed: 2, total: 2 } }), { timeout: 4000 })
    const saved = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
    expect(saved.units.flatMap(unit => unit.eventIds)).toContain(event.id)
    expect(mode === 'native' ? hostCalls : step).toHaveBeenCalled()
  })

  it('lets a user pause and terminate while waiting without issuing a model request', async () => {
    const f = await fixture(1)
    const { job, event } = await pendingProjection(f)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const runtime = runtimeFor(f.database, step)
    const started = await runtime.adminDreamingControl(f.namespace, 'start') as any
    await runtime.adminDreamingControl(f.namespace, 'pause', started.run.id)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', calls: 0 } }))
    const other = await f.reopen()
    await other.completeTopicProjection(job.jobId, { topics: [{ title: '收尾章节', description: '暂停仍允许既有投影收尾',
      sourceEventIds: [event.id], sections: [{ title: '新小节', sourceEventIds: [event.id] }], overview: [] }] })
    expect(await other.claimNextTopicProjection()).toBeNull()
    await runtime.adminDreamingControl(f.namespace, 'terminate', started.run.id)
    expect(step).not.toHaveBeenCalled()
    expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'terminated' } })
  })

  it.each(['finish', 'terminate'] as const)('reserves only the selected namespace across connections and pause, and releases it on %s', async end => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    const other = await f.reopen()
    await other.addEvent({ title: '之后的投影待办', summary: '不能抢占 Dreaming 的目录', sourceBlockId: f.block.id, sourceMessageIds: [f.block.l5Raw[0]!.id] })
    expect(other.hasPendingTopicWork()).toBe(false)
    expect(await other.claimNextTopicProjection()).toBeNull()
    await f.memory.reloadFromStorage()
    await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '用户暂停' })
    const cold = await f.reopen()
    expect(cold.hasPendingTopicWork()).toBe(false)
    expect(await cold.claimNextTopicProjection()).toBeNull()
    const different = await StrataGate.open({ database: f.database, namespace: 'independent-namespace', blockTurnSize: 1, disableElementProjection: true,
      summarizer: async () => ({ l0Title: '独立空间', l0Tags: [], l1Summary: '独立空间', l2Keypoints: [], shouldExtract: false }) })
    try {
      await different.appendTurn({ user: '另一个空间', assistant: '记录' })
      const block = different.listBlocks()[0]!
      await different.addEvent({ title: '其他空间待办', summary: '不被这个 Dreaming 阻挡', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      expect(await different.claimNextTopicProjection()).not.toBeNull()
    } finally { await different.close() }
    await f.memory.reloadFromStorage()
    if (end === 'finish') {
      run = await f.memory.dreaming({ kind: 'resume', id: run.id, owner: 'a' })
      await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    } else await f.memory.dreaming({ kind: 'terminate', id: run.id })
    await cold.reloadFromStorage()
    expect(cold.hasPendingTopicWork()).toBe(true)
    expect(await cold.claimNextTopicProjection()).not.toBeNull()
  })

  it('finishes waiting after a projection lease expires and rejects its late result without overwriting Dreaming', async () => {
    let now = Date.now()
    const f = await fixture(1, undefined, undefined, () => new Date(now))
    const { job, event } = await pendingProjection(f)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'a' })
    expect(run.waitingForProjection).toBe(true)
    // Advance the fixture clock while renewing only Dreaming, as if the
    // projection's owning process crashed and stopped renewing its own lease.
    for (let minute = 0; minute < 6; minute++) {
      now += 60_000
      await f.memory.dreaming({ kind: 'heartbeat', ...claim(run) })
    }
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    expect(run.waitingForProjection).not.toBe(true)
    await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: 'Dreaming 已整理' }] })
    await expect(f.memory.completeTopicProjection(job.jobId, { topics: [{ title: '过期投影', description: '迟到结果',
      sourceEventIds: [event.id], overview: [] }] })).rejects.toThrow('source-changed')
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('Dreaming 已整理')
    await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    expect(await f.memory.claimNextTopicProjection()).not.toBeNull()
  })

  it('resumes waiting after a host restart and handles a failed draining projection without spending Dreaming calls early', async () => {
    const f = await fixture(1)
    const { job } = await pendingProjection(f)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const first = runtimeFor(f.database, step)
    const status = await first.adminDreamingControl(f.namespace, 'start') as any
    await first.close()
    expect(step).not.toHaveBeenCalled()
    const next = runtimeFor(f.database, step)
    await next.adminDreamingControl(f.namespace, 'resume', status.run.id)
    expect(step).not.toHaveBeenCalled()
    const other = await f.reopen()
    await (next as any).retryTopicWrite(f.namespace, other, () => other.failTopicProjection(job.jobId, new Error('test provider failure')))
    await vi.waitFor(async () => expect(await next.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', completed: 1 } }))
    expect(step).toHaveBeenCalledTimes(1)
  })

  it('stops a changed-directory proposal immediately in the native runner without another model request', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => { throw new Error('legacy must not run') })
    const requests = vi.fn()
    const ctx = await nativeHost(runtime, f.directory, async function* () {
      requests()
      await editTopicOutsideDreaming(f)
      yield* nativeCall('dreaming_directory', { operations: [{ kind: 'rename-chapter', title: '过期提案' }] })
    })
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: {
      status: 'paused', replanRequired: true, calls: 1, reason: expect.stringContaining('终止本轮后重新开始') } }))
    const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
    await ctx.agents.get(status.sessionId)!.whenIdle()
    expect(requests).toHaveBeenCalledTimes(1)
    const history = JSON.stringify(ctx.agents.get(status.sessionId)!.session.deriveMessages())
    expect(history).toContain('请从总览或 Dreaming 页面终止本轮后重新开始')
    expect(await runtime.adminDreamingControl(f.namespace, 'terminate', status.id)).toMatchObject({ run: { status: 'terminated' } })
    expect((await f.reopen()).getMemoryTopic(f.topicId)?.title).toBe('并发改名')
  })

  it('marks an old paused directory conflict as requiring replan on resume without spending a model call', async () => {
    const f = await fixture(1)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '连续调用没有有效进展，断点已保存' })
    await editTopicOutsideDreaming(f)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const runtime = runtimeFor(f.database, step)
    expect(await runtime.adminDreamingControl(f.namespace, 'resume', run.id)).toMatchObject({ run: {
      status: 'paused', replanRequired: true, calls: 0, reason: expect.stringContaining('继续本轮无法解除冲突') } })
    expect(step).not.toHaveBeenCalled()
    await expect(runtime.adminDreamingControl(f.namespace, 'resume', run.id)).rejects.toThrow('终止本轮后重新开始')
  })

  it('lets the Agent retrieve, modify and finish through the real persistent runner', async () => {
    const f = await fixture()
    const actions = [
      { tool: 'dreaming_search', args: { kind: 'events', query: '目录' } },
      { tool: 'dreaming_directory', args: { operations: [{ kind: 'rename-section', from: '开发', title: '协作' }] } },
      { tool: 'finish', args: {} },
    ]
    const step = vi.fn(async () => actions.shift()!)
    const runtime = runtimeFor(f.database, step)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed', completed: 1, changedBatches: 1 } }), { timeout: 3000 })
    await f.memory.reloadFromStorage()
    expect(f.memory.getMemoryTopic(f.topicId)?.sections?.[0]?.title).toBe('协作')
    expect(step).toHaveBeenCalledTimes(3)
    expect((step.mock.calls[1] as any[])[0].recentTools[0].result).not.toHaveProperty('batchId')
  })

  it('terminates an outstanding model call and discards its late directory proposal', async () => {
    const f = await fixture()
    let release!: (value: any) => void
    const step = vi.fn(() => new Promise(resolve => { release = resolve }))
    const runtime = runtimeFor(f.database, step)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(step).toHaveBeenCalled())
    const status = await runtime.adminDreamingStatus(f.namespace) as { run: { id: string } }
    await runtime.adminDreamingControl(f.namespace, 'terminate', status.run.id)
    release({ tool: 'dreaming_directory', args: { operations: [{ kind: 'rename-chapter', title: '迟到' }] } })
    await runtime.close()
    await f.memory.reloadFromStorage()
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('项目')
    expect(f.memory.exportSnapshot().memoryTopicState?.dreaming?.status).toBe('terminated')
  })

  it.each(['detached', 'native'] as const)('resumes a persisted legacy token limit through the %s runner without losing progress', async mode => {
    const f = await fixture(25)
    let run = await f.memory.dreaming({ kind: 'start', owner: 'old' })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'apply', ...claim(run), operations: [{ kind: 'rename-chapter', title: '已保存的整理' }] })
    run = await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'prepare', ...claim(run) })
    run = await f.memory.dreaming({ kind: 'suspend', ...claim(run), reason: '已达到本轮消耗边界' })
    // Seed the old on-disk format, rather than create a cap via the new API.
    await seedLegacyTokenLimit(f)
    const before = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
    expect(before).toMatchObject({ status: 'paused', cursor: 1, changedBatches: 1, tokenLimit: 1000, estimatedTokens: 17769 })
    const step = vi.fn(async (payload: any) => {
      expect(payload.completedBatches).toBe(1)
      expect(payload).not.toHaveProperty('tokenBoundary')
      expect(payload).not.toHaveProperty('estimatedTokensConsumed')
      expect(payload.retrievedEvidenceIds).toEqual(Object.keys(before.evidenceVersions))
      expect(payload.currentTopic.title).toBe('已保存的整理')
      return { tool: 'finish', args: {} }
    })
    const runtime = runtimeFor(f.database, step)
    expect((await runtime.adminDreamingStatus(f.namespace) as any).run.reason).toBe('上次整理已暂停，可以继续；已完成的修改已保存。')
    let ctx: Context | undefined
    let finished = false
    if (mode === 'native') ctx = await nativeHost(runtime, f.directory, async function* (options) {
      expect(options.maxTokens).toBeUndefined()
      if (finished) {
        yield { type: 'text-delta', index: 0, text: '完成。' }; yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        const action = await step(directoryTask(options))
        finished = true
        yield* nativeCall(action.tool === 'finish' ? 'dreaming_finish' : action.tool, action.args)
      }
    })
    await runtime.adminDreamingControl(f.namespace, 'resume', run.id)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { id: run.id, status: 'completed', completed: before.units.length, changedBatches: 1 } }))
    const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
    if (ctx) await ctx.agents.get(status.sessionId)!.whenIdle()
    await f.memory.reloadFromStorage()
    const saved = f.memory.exportSnapshot().memoryTopicState!.dreaming!
    expect(saved).toMatchObject({ id: run.id, tokenLimit: null, reason: null, changedBatches: 1 })
    expect(saved.estimatedTokens).toBeGreaterThan(17769)
    expect(saved.epoch).toBeGreaterThan(before.epoch)
    expect(f.memory.getMemoryTopic(f.topicId)?.title).toBe('已保存的整理')
    expect(status).not.toHaveProperty('tokenLimit')
    expect(step).toHaveBeenCalledTimes(1)
  })

  it('ignores a legacy tokenLimit query when starting from the admin API', async () => {
    const f = await fixture(1)
    const runtime = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }))
    const response = { statusCode: 0, setHeader: () => {}, end: () => {} }
    await handleAdminRequest(runtime, { method: 'POST', url: `/api/stratagate/dreaming?namespace=${f.namespace}&action=start&tokenLimit=1` }, response)
    expect(response.statusCode).toBe(200)
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed' } }))
    const saved = (await f.reopen()).exportSnapshot().memoryTopicState!.dreaming!
    expect(saved.tokenLimit).toBeNull()
    expect(saved.estimatedTokens).toBeGreaterThan(1)
  })

  it('pauses a repeated unproductive tool loop and retains the checkpoint', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => ({ tool: 'dreaming_search', args: { kind: 'events', query: '目录' } }))
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(async () => expect(await runtime.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'paused', completed: 0, calls: 3 } }), { timeout: 3000 })
  })

  it('persists graceful shutdown as paused and resumes from a new Runtime', async () => {
    const f = await fixture()
    const step = vi.fn(() => new Promise(() => {}))
    const runtime = runtimeFor(f.database, step, true)
    await runtime.adminDreamingControl(f.namespace, 'start')
    await vi.waitFor(() => expect(step).toHaveBeenCalled())
    await runtime.close()
    const next = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }))
    const status = await next.adminDreamingStatus(f.namespace) as { run: { id: string; status: string } }
    expect(status.run.status).toBe('paused')
    await next.adminDreamingControl(f.namespace, 'resume', status.run.id)
    await vi.waitFor(async () => expect(await next.adminDreamingStatus(f.namespace)).toMatchObject({ run: { status: 'completed' } }))
  })

  it('validates admin methods and arguments before any write', async () => {
    const f = await fixture()
    const runtime = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }))
    for (const [method, url, expected] of [
      ['GET', '/api/stratagate/dreaming', 400],
      ['DELETE', `/api/stratagate/dreaming?namespace=${f.namespace}`, 405],
      ['POST', `/api/stratagate/dreaming?namespace=${f.namespace}&action=terminate`, 400],
    ] as const) {
      const response = { statusCode: 0, setHeader: () => {}, end: () => {} }
      await handleAdminRequest(runtime, { method, url }, response)
      expect(response.statusCode).toBe(expected)
    }
    expect(f.memory.exportSnapshot().memoryTopicState?.dreaming).toBeUndefined()
  })

  it('retries the first automatic completion after restart using its original workspace, date, cutoff and report', async () => {
    const date = '2026-11-19'
    let at = Date.parse('2026-11-18T16:30:00Z')
    const f = await fixture(2, '决定重启前先保留待写队列。', 'dreaming-test', () => new Date(at))
    const unit = { topicId: '', eventIds: f.events.map(event => event.id) }
    const start = (trigger: 'manual' | 'automatic') => f.memory.dreaming({
      kind: 'start', owner: 'owner', trigger, discovery: { versions: {}, units: [unit] },
    })
    const finish = (run: DreamingRun) => f.memory.dreaming({ kind: 'finish-unit', ...claim(run), letterTimeZone: 'Asia/Shanghai' })
    const complete = async (trigger: 'manual' | 'automatic', index: number) => {
      const run = await start(trigger)
      const id = f.events[index]!.id
      const { result, evidenceIds } = await dreamingTool(f.memory, run, { tool: 'dreaming_read', args: { kind: 'event', id } })
      await f.memory.dreaming({ kind: 'checkpoint', ...claim(run), trace: { tool: 'dreaming_read', args: { kind: 'event', id }, result }, evidenceIds, estimatedTokens: 0 })
      await f.memory.editDreamingEvent(claim(run), { kind: 'update', id, title: index === 0 ? '保留待写队列' : '第二次整理' })
      return finish(run)
    }
    const archive = new DailyLetters(f.database)
    cleanups.push(async () => archive.close())
    await finish(await start('manual'))
    const paused = await start('automatic')
    await f.memory.dreaming({ kind: 'pause', id: paused.id })
    expect(await finish(paused)).toMatchObject({ status: 'paused' })
    await f.memory.dreaming({ kind: 'terminate', id: paused.id })
    expect(archive.due(at)).toEqual([])

    const first = await complete('automatic', 0)
    expect(archive.due(at)).toMatchObject([{ date, run_id: first.id }])
    const failedClaim = archive.claim(f.namespace, date, at)!
    const { nextRetryAt } = archive.recordFailure(f.namespace, date, failedClaim, 'temporary model failure', at)
    expect(archive.due(nextRetryAt - 1)).toEqual([])

    at += 30 * 60_000
    await f.memory.appendTurn({ user: '这条消息在第一次整理以后才写入。', assistant: '稍后处理。' })
    const second = await complete('automatic', 1)
    expect(second.id).not.toBe(first.id)
    expect(archive.due(at)).toMatchObject([{ date, run_id: first.id }])

    const write = vi.fn(async () => ({ title: '那条队列留下来了', signature: '小墨', paragraphs: ['林工，今天把重启前的队列安顿好了。'] }))
    const a = runtimeFor(f.database, async () => { throw new Error('Dreaming should not run') }, false, write)
    const b = runtimeFor(f.database, async () => { throw new Error('Dreaming should not run') }, false, write)
    const host = { run: async () => {}, open: async () => '', close: async () => {} }
    a.setDreamingHost(host)
    b.setDreamingHost(host)
    a.applyLiveDailyNotes(undefined, 'UTC', undefined)
    a.updatePersistentProfile('assistantPreferredName', '小墨', 'settings')
    const drain = (runtime: StrataGateRuntime) => (runtime as any).checkDreamingLetters(nextRetryAt)
    await Promise.all([drain(a), drain(b)])
    expect(write).toHaveBeenCalledExactlyOnceWith(
      { date, messages: [{ role: 'user', text: '决定重启前先保留待写队列。' }, { role: 'assistant', text: '记录。' }] },
      expect.stringContaining('小墨'),
    )
    expect(archive.dates(f.namespace)).toEqual([date])
    expect(archive.read(f.namespace, date)).toMatchObject({
      title: '那条队列留下来了', profileStyled: true,
      reports: [{ id: first.id, changes: { editedEvents: 1, items: [{ label: '保留待写队列' }] } }],
    })
    expect(archive.read('other-workspace', date)).toBeNull()

    // The next local day can have its own letter even without new chat material.
    at = Date.parse('2026-11-19T16:00:00Z')
    await finish(await start('automatic'))
    await (a as any).checkDreamingLetters(at)
    expect(archive.read(f.namespace, '2026-11-20')).toMatchObject({ paragraphs: ['今天的记忆整理已完成。'], reports: [] })
    expect(write).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('lets Dreaming update, supersede, merge, and delete agentEvents (including openTail) and pinned cards across reopen', async () => {
    let tick = Date.parse('2026-11-20T09:00:00Z')
    const f = await fixture(0, 'Initial policy: use Redis.', 'dreaming-agent-edit', () => new Date(tick += 1000))
    const pinnedDerived = await f.memory.addEvent({
      title: 'Pinned Redis policy',
      summary: 'The service uses Redis.',
      sourceBlockId: f.block.id,
      sourceMessageIds: [f.block.l5Raw[0]!.id],
    })
    await f.memory.pinEvent(pinnedDerived.id, true)
    await f.memory.reserveUserMessage({
      id: 'open-msg-1',
      content: 'Actually we switched to PostgreSQL and dropped Memcached.',
      threadId: 'thread-open',
    })
    const agentOne = await f.memory.recordAgentEvent({
      content: 'Service switched to PostgreSQL.',
      category: 'correction',
      threadId: 'thread-open',
    })
    const agentDup = await f.memory.recordAgentEvent({
      content: 'Database backend is PostgreSQL.',
      category: 'fact',
      threadId: 'thread-open',
    })
    const agentDrop = await f.memory.recordAgentEvent({
      content: 'Obsolete Memcached note.',
      category: 'fact',
      threadId: 'thread-open',
    })

    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const readSource = async (kind: string, id: string) => {
      const action = { tool: 'dreaming_read', args: { kind, id } }
      const { result, evidenceIds } = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...action, result }, evidenceIds, estimatedTokens: 0 })
    }
    for (const id of [pinnedDerived.id, agentOne.eventId!, agentDup.eventId!, agentDrop.eventId!]) {
      await readSource('event', id)
    }
    await readSource('message', f.block.l5Raw[0]!.id)
    await readSource('message', 'open-msg-1')

    await f.memory.editDreamingEvent(claim(run), {
      kind: 'update',
      id: agentOne.eventId!,
      title: 'Service backend PostgreSQL',
      summary: 'Service switched from Redis to PostgreSQL.',
      sourceMessageIds: ['open-msg-1'],
    })
    await readSource('event', agentOne.eventId!)
    await f.memory.editDreamingEvent(claim(run), {
      kind: 'supersede',
      id: agentOne.eventId!,
      otherIds: [pinnedDerived.id],
      reason: 'PostgreSQL replaced pinned Redis policy',
    })
    await readSource('event', agentOne.eventId!)
    await f.memory.editDreamingEvent(claim(run), {
      kind: 'merge',
      id: agentOne.eventId!,
      otherIds: [agentDup.eventId!],
      title: 'Service backend PostgreSQL',
      summary: 'Service switched from Redis to PostgreSQL.',
    })
    await f.memory.editDreamingEvent(claim(run), {
      kind: 'delete',
      id: agentDrop.eventId!,
      reason: 'Obsolete Memcached note',
    })

    const reopened = await f.reopen()
    expect(reopened.listEvents().find(card => card.id === pinnedDerived.id)).toMatchObject({
      status: 'superseded',
      supersededBy: agentOne.eventId,
    })
    expect(reopened.listAgentEvents().find(card => card.id === agentOne.eventId)).toMatchObject({
      title: 'Service backend PostgreSQL',
      summary: 'Service switched from Redis to PostgreSQL.',
      sourceMessageIds: ['open-msg-1'],
      temporal: expect.objectContaining({ supersedesEventIds: [pinnedDerived.id] }),
    })
    expect(reopened.listAgentEvents().some(card => card.id === agentDup.eventId)).toBe(false)
    expect(reopened.listAgentEvents().some(card => card.id === agentDrop.eventId)).toBe(false)
  })

  it('keeps a single task with bounded context and makes every changed card reachable on demand', async () => {
    const now = () => new Date('2026-11-21T06:00:00.000Z')
    const f = await fixture(0, '初始对话。', 'dreaming-today-paths', now)
    for (let index = 0; index < 25; index++) {
      await f.memory.appendTurn({
        threadId: `thread-${index}`,
        user: `普通对话轮次 ${index}`,
        assistant: '好的。',
        createdAt: '2026-11-21T06:00:00.000Z',
      })
    }
    const firstBlock = f.memory.listBlocks()[0]!
    for (let index = 0; index < 48; index++) {
      await f.memory.addEvent({
        title: `第一批事件 ${index}`,
        summary: `批量事件摘要 ${index}。`,
        sourceBlockId: firstBlock.id,
        sourceMessageIds: [firstBlock.l5Raw[0]!.id],
      })
    }
    const agentCard = await f.memory.recordAgentEvent({
      content: '腾讯实习进展：已拿到组面通知，下周二下午三点面试。这里有一段很长的补充背景说明。',
      category: 'fact',
      threadId: 'thread-0',
    })
    const forgottenBlock = (await f.memory.appendTurn({
      threadId: 'forgotten-thread',
      user: 'ForgottenPathSecret',
      assistant: '记下。',
      createdAt: '2026-11-21T06:00:00.000Z',
    })).sealedBlock!
    const forgottenEvent = await f.memory.addEvent({
      title: 'HiddenEventTitle',
      summary: 'HiddenEventSummary',
      sourceBlockId: forgottenBlock.id,
      sourceMessageIds: [forgottenBlock.l5Raw[0]!.id],
    })
    await f.memory.forgetEvent(forgottenEvent.id)

    const run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    expect(run.units).toHaveLength(1)
    const payload = dreamingPayload(f.memory, run) as any
    expect(payload.events).toHaveLength(16)
    expect(payload.changeCounts).toMatchObject({ events: 49 })
    expect(payload.blocks).toHaveLength(16)
    expect(payload.changeCounts.blocks).toBeGreaterThan(16)
    expect(payload).not.toHaveProperty('directorySkeleton')
    expect(payload).toMatchObject({ currentDate: '2026-11-21', timeZone: 'Asia/Shanghai' })
    expect(dreamingPayload(f.memory, run, 'America/Los_Angeles')).toMatchObject({ currentDate: '2026-11-20', timeZone: 'America/Los_Angeles' })
    const blockIds: string[] = []
    let blockOffset: number | null = 0
    do {
      const { result } = await dreamingTool(f.memory, run, { tool: 'dreaming_search', args: { kind: 'changes', changeKind: 'blocks', query: '', offset: blockOffset, limit: 20 } })
      const resultPage = result as { total: number; nextOffset: number | null; items: { id: string }[] }
      expect(resultPage.total).toBe(payload.changeCounts.blocks)
      blockIds.push(...resultPage.items.map(item => item.id))
      blockOffset = resultPage.nextOffset
    } while (blockOffset !== null)
    expect(new Set(blockIds).size).toBe(payload.changeCounts.blocks)
    expect(payload).not.toHaveProperty('totalBatches')
    const ids = []
    let offset: number | null = 0
    do {
      const { result } = await dreamingTool(f.memory, run, { tool: 'dreaming_search', args: { kind: 'changes', query: '', offset, limit: 20 } })
      const page = result as { total: number; nextOffset: number | null; items: { id: string }[] }
      expect(page.total).toBe(49)
      ids.push(...page.items.map(item => item.id))
      offset = page.nextOffset
    } while (offset !== null)
    expect(new Set(ids).size).toBe(49)
    expect(ids).toContain(agentCard.eventId)
    expect(ids).not.toContain(forgottenEvent.id)
    expect(await f.memory.dreaming({ kind: 'finish-unit', ...claim(run) })).toMatchObject({ status: 'completed', cursor: 1 })
    expect(JSON.stringify(payload)).not.toContain('ForgottenPathSecret')
    expect(JSON.stringify(payload)).not.toContain('HiddenEventTitle')
  })

  it('keeps earlier-today watermarked agent-recorded cards visible when a block seals later the same day', async () => {
    const now = () => new Date('2026-11-21T08:00:00.000Z')
    const f = await fixture(0, '早些时候的对话。', 'dreaming-watermarked-today', now)
    const agentCard = await f.memory.recordAgentEvent({
      content: '腾讯实习：今天确认入职时间为下周一。',
      category: 'fact',
      threadId: 'thread-today',
    })

    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    while (run.status === 'running') {
      run = await f.memory.dreaming({ ...claim(run), kind: 'finish-unit' })
    }
    expect(run.status).toBe('completed')

    await f.memory.appendTurn({
      threadId: 'thread-today',
      user: '顺便把腾讯实习入职资料发给 HR 了。',
      assistant: '收到。',
      createdAt: '2026-11-21T08:30:00.000Z',
    })
    const nextRun = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const payload = dreamingPayload(f.memory, nextRun) as any
    expect(payload.events).toEqual([])
    expect(payload.todayAndChanged.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: agentCard.eventId,
        source: 'agent-recorded',
        status: 'active',
      }),
    ]))
  })

  it('delivers todayAndChanged to a live DSH native Dreaming session so the model reads and updates an agent-recorded card without creating a duplicate', async () => {
    const f = await fixture(0, '腾讯实习初步沟通。', 'dreaming-e2e-today-agent')
    const firstTurn = await f.memory.appendTurn({
      threadId: 'thread-0',
      user: '腾讯实习最新进展：已提交入职资料。',
      assistant: '记下。',
    })
    for (let index = 1; index < 25; index++) {
      await f.memory.appendTurn({
        threadId: `thread-${index}`,
        user: `普通对话轮次 ${index}`,
        assistant: '好的。',
      })
    }
    const agentCard = await f.memory.recordAgentEvent({
      content: '腾讯实习：已拿到录用通知，下周一入职。',
      category: 'fact',
      threadId: 'thread-0',
    })
    const updateMessageId = firstTurn.sealedBlock!.l5Raw[0]!.id
    const runtime = runtimeFor(f.database, async () => { throw new Error('DSH native host is required') })
    const memoryTasks: any[] = []
    const steps: Array<readonly [string, Record<string, unknown>]> = [
      ['dreaming_read', { kind: 'event', id: agentCard.eventId! }],
      ['dreaming_read', { kind: 'message', id: updateMessageId }],
      ['dreaming_write', {
        target: 'event',
        kind: 'update',
        id: agentCard.eventId!,
        title: '腾讯实习录用与入职资料',
        summary: '已拿到录用通知，下周一入职并已提交入职资料。',
        sourceMessageIds: [updateMessageId],
      }],
      ['dreaming_finish', { summary: '第一批已更新已有主动记忆卡' }],
    ]
    let stepIndex = 0
    const ctx = await nativeHost(runtime, f.directory, async function* (options) {
      const latestTask = options.messages.flatMap((message: any) => message.role === 'user' ? message.content.flatMap((block: any) => {
        if (block.type !== 'text') return []
        try { const value = JSON.parse(block.text); return value.currentMemoryTask ? [value.currentMemoryTask] : [] } catch { return [] }
      }) : []).at(-1)
      if (latestTask && stepIndex === 0) memoryTasks.push(latestTask)
      const step = steps[stepIndex++]
      if (step) { yield* nativeCall(step[0], step[1], `e2e-today-${stepIndex}`); return }
      yield { type: 'text-delta', index: 0, text: '整理完成。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, true, 'memory')

    await runtime.adminDreamingControl(f.namespace, 'start')
    let sessionId: any
    await vi.waitFor(async () => {
      const status = (await runtime.adminDreamingStatus(f.namespace) as any).run
      expect(status).toMatchObject({ status: 'completed', changedBatches: 1 })
      sessionId = status.sessionId
    }, { timeout: 20_000 })
    await ctx.agents.get(sessionId)?.whenIdle()

    expect(memoryTasks).toHaveLength(1)
    expect(memoryTasks[0]).toMatchObject({
      scope: 'memory',
      phase: 'orient',
      events: expect.arrayContaining([
        expect.objectContaining({
          id: agentCard.eventId,
          source: 'agent-recorded',
          status: 'active',
        }),
      ]),
      blocks: expect.arrayContaining([expect.objectContaining({ threadId: 'thread-0' })]),
    })

    const reopened = await f.reopen()
    const activeEvents = reopened.listAllEvents().filter(event => event.status === 'active')
    expect(activeEvents).toHaveLength(1)
    expect(activeEvents[0]).toMatchObject({
      id: agentCard.eventId,
      title: '腾讯实习录用与入职资料',
      summary: '已拿到录用通知，下周一入职并已提交入职资料。',
      sourceMessageIds: [updateMessageId],
    })
  }, 30_000)

  it('Issue #190: persists permanent Dreaming auto-disable & daily budget across restarts and suspends when daily budget is exceeded', async () => {
    const f = await fixture(2)
    const step = vi.fn(async () => ({ tool: 'finish', args: {} }))
    const runtime1 = runtimeFor(f.database, step, true)
    try {
      // Save settings via admin API (POST action=settings).
      let body = ''
      const res = { statusCode: 0, setHeader: () => {}, end: (chunk?: string) => { body = String(chunk ?? '') } }
      const req = {
        method: 'POST',
        url: `/api/stratagate/dreaming?namespace=${encodeURIComponent(f.namespace)}&action=settings`,
        headers: { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify({ autoEnabled: false, dailyTokenBudget: 100_000, dailyLettersEnabled: false }))
        },
      }
      await handleAdminRequest(runtime1, req as never, res as never)
      expect(res.statusCode).toBe(200)
      const parsed = JSON.parse(body)
      expect(parsed.settings).toEqual({ autoEnabled: false, dailyTokenBudget: 100_000, dailyLettersEnabled: false, disabledNamespaces: [], workspaceAutoEnabled: true })
    } finally {
      await runtime1.close()
    }

    // Reopen runtime: settings survive restart and block automatic Dreaming + enforce daily budget on detached run.
    const runtime2 = runtimeFor(f.database, step, true)
    try {
      const status = await runtime2.adminDreamingStatus(f.namespace) as {
        settings: { autoEnabled: boolean; dailyTokenBudget: number; dailyLettersEnabled: boolean }
        usage: { effectiveTokens: number; budget: number; budgetExceeded: boolean }
      }
      expect(status.settings).toEqual({ autoEnabled: false, dailyTokenBudget: 100_000, dailyLettersEnabled: false, disabledNamespaces: [], workspaceAutoEnabled: true })
      expect(status.usage.budget).toBe(100_000)
      expect(status.usage.budgetExceeded).toBe(false)

      // Simulate already-spent today's Dreaming tokens above budget -> run suspends before issuing model step.
      runtime2.diagnostics.record({ namespace: f.namespace, stage: 'dreamingStep' }, { modelCalls: 1, totalTokens: 120_000, totalTokenCalls: 1 })
      expect(runtime2.dreamingDailyUsage().budgetExceeded).toBe(true)
      await runtime2.adminDreamingControl(f.namespace, 'start')
      await vi.waitFor(async () => {
        const after = await runtime2.adminDreamingStatus(f.namespace) as { run?: { status?: string; reason?: string } }
        expect(after.run?.status).toBe('paused')
        expect(after.run?.reason).toContain('今日已达上限')
      }, { timeout: 3000 })
      expect(step).not.toHaveBeenCalled()
    } finally {
      await runtime2.close()
    }
  })

  it('Issue #190: DailyLetters applies exponential backoff, caps at 3 attempts, and opens 24h circuit when never succeeded', async () => {
    const f = await fixture(1)
    const store = new DailyLetters(f.database)
    try {
      const t0 = Date.parse('2026-11-24T01:00:00.000Z')
      const claim1 = store.claim(f.namespace, '2026-11-23', t0)
      expect(claim1).toBeTruthy()
      const fail1 = store.recordFailure(f.namespace, '2026-11-23', claim1!, new Error('token-limit'), t0)
      expect(fail1.attempts).toBe(1)
      expect(fail1.exhausted).toBe(false)
      // Immediate re-claim within 15m backoff must be rejected.
      expect(store.claim(f.namespace, '2026-11-23', t0 + 5 * 60_000)).toBeNull()
      // After 15m backoff, second attempt is allowed.
      const claim2 = store.claim(f.namespace, '2026-11-23', t0 + 16 * 60_000)
      expect(claim2).toBeTruthy()
      const fail2 = store.recordFailure(f.namespace, '2026-11-23', claim2!, new Error('token-limit'), t0 + 16 * 60_000)
      expect(fail2.attempts).toBe(2)
      expect(fail2.exhausted).toBe(false)
      // Within 60m backoff, rejected.
      expect(store.claim(f.namespace, '2026-11-23', t0 + 40 * 60_000)).toBeNull()
      // After 60m backoff, 3rd attempt exhausts and trips circuit breaker (0 historical successes).
      const t3 = t0 + 80 * 60_000
      const claim3 = store.claim(f.namespace, '2026-11-23', t3)
      expect(claim3).toBeTruthy()
      const fail3 = store.recordFailure(f.namespace, '2026-11-23', claim3!, new Error('token-limit'), t3)
      expect(fail3.attempts).toBe(3)
      expect(fail3.exhausted).toBe(true)
      expect(store.isCircuitOpen(f.namespace, t3 + 60_000)).toBe(true)
      expect(store.claim(f.namespace, '2026-11-22', t3 + 60_000)).toBeNull()
      // After 24h cooldown, circuit closes again.
      expect(store.isCircuitOpen(f.namespace, t3 + 24 * 60 * 60_000 + 1)).toBe(false)
    } finally {
      store.close()
    }
  })

  it('disabling autoEnabled from workspace B immediately aborts workspace A automatic Dreaming and still allows manual resume', async () => {
    const wsA = await fixture(2, '工作区 A 的待整理记忆', 'workspace-a')
    const wsB = await StrataGate.open({
      database: wsA.database,
      namespace: 'workspace-b',
      blockTurnSize: 1,
      disableElementProjection: true,
      summarizer: async () => ({ l0Title: 'B', l0Tags: [], l1Summary: '工作区 B', l2Keypoints: [], shouldExtract: false }),
    })
    cleanups.push(async () => { await wsB.close() })
    await wsB.appendTurn({ user: '工作区 B 的消息', assistant: '已记录。' })
    await new Promise(resolve => setTimeout(resolve, 20))
    await wsA.memory.appendTurn({ user: '工作区 A 最近活跃', assistant: '已记录。' })

    const runtime = runtimeFor(wsA.database, async () => { throw new Error('legacy') })
    let requests = 0
    let firstAborted = false
    let enteredFirst = false
    let releaseFirst!: () => void
    await nativeHost(runtime, wsA.directory, async function* (options) {
      requests += 1
      if (requests === 1) {
        enteredFirst = true
        await new Promise<void>(resolve => {
          releaseFirst = resolve
          options.signal.addEventListener('abort', () => { firstAborted = true; resolve() }, { once: true })
        })
        yield { type: 'finish', reason: { kind: options.signal.aborted ? 'aborted' : 'stop' } }
        return
      }
      if (requests === 2) {
        yield* nativeCall('dreaming_finish', { summary: '手动继续完成本批' })
        return
      }
      yield { type: 'text-delta', index: 0, text: '本轮已完成。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, true, 'memory')

    const internal = runtime as unknown as { lastMainActivity: number; checkAutomaticDreaming(now: number): Promise<void> }
    const start = Date.now()
    internal.lastMainActivity = start
    await internal.checkAutomaticDreaming(start + DREAMING_IDLE_TIME)
    await vi.waitFor(() => expect(enteredFirst).toBe(true), { timeout: 3000 })
    expect(firstAborted).toBe(false)

    // Turn off autoEnabled from workspace B via HTTP admin API.
    let body = ''
    const res = { statusCode: 0, setHeader: () => {}, end: (chunk?: string) => { body = String(chunk ?? '') } }
    const req = {
      method: 'POST',
      url: '/api/stratagate/dreaming?namespace=workspace-b&action=settings',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ autoEnabled: false }))
      },
    }
    await handleAdminRequest(runtime, req as never, res as never)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(body).settings.autoEnabled).toBe(false)

    await vi.waitFor(() => expect(firstAborted).toBe(true), { timeout: 3000 })
    await vi.waitFor(async () => {
      const statusA = await runtime.adminDreamingStatus('workspace-a') as { run?: { id?: string; status?: string; reason?: string } }
      expect(statusA.run?.status).toBe('paused')
      expect(statusA.run?.reason).toContain('已关闭自动 Dreaming')
    }, { timeout: 3000 })
    expect(requests).toBe(1)
    await wsA.memory.reloadFromStorage()
    expect(wsA.memory.exportSnapshot().memoryTopicState?.dreaming?.interrupted).toBeUndefined()

    // Subsequent automatic idle checks must not restart workspace A or start workspace B.
    await internal.checkAutomaticDreaming(start + DREAMING_IDLE_TIME + 120_000)
    expect(requests).toBe(1)

    // Explicit manual resume on workspace A's paused run must be treated as manual and finish even while autoEnabled=false.
    const pausedStatus = await runtime.adminDreamingStatus('workspace-a') as { run: { id: string } }
    await runtime.adminDreamingControl('workspace-a', 'resume', pausedStatus.run.id)
    await vi.waitFor(async () => {
      const completedStatus = await runtime.adminDreamingStatus('workspace-a') as { run?: { status?: string } }
      expect(completedStatus.run?.status).toBe('completed')
    }, { timeout: 3000 })
    await wsA.memory.reloadFromStorage()
    expect(wsA.memory.exportSnapshot().memoryTopicState?.dreaming?.trigger).toBe('manual')
    releaseFirst()
  })

  it('disabling autoEnabled from workspace B does not interrupt a manual or manually-resumed run in workspace A', async () => {
    const wsA = await fixture(2, '工作区 A 手动整理测试', 'workspace-manual-a')
    const wsB = await StrataGate.open({
      database: wsA.database,
      namespace: 'workspace-manual-b',
      blockTurnSize: 1,
      disableElementProjection: true,
      summarizer: async () => ({ l0Title: 'B', l0Tags: [], l1Summary: 'B', l2Keypoints: [], shouldExtract: false }),
    })
    cleanups.push(async () => { await wsB.close() })
    await wsB.appendTurn({ user: '工作区 B', assistant: '收到。' })
    await new Promise(resolve => setTimeout(resolve, 20))
    await wsA.memory.appendTurn({ user: '工作区 A 最近活跃', assistant: '已记录。' })

    const runtime = runtimeFor(wsA.database, async () => { throw new Error('legacy') })
    let requests = 0
    let aborted = false
    let entered = false
    let release!: () => void
    await nativeHost(runtime, wsA.directory, async function* (options) {
      requests += 1
      if (requests === 1) {
        entered = true
        await new Promise<void>(resolve => {
          release = resolve
          options.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
        })
        if (options.signal.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted' } }
          return
        }
        yield* nativeCall('dreaming_finish', { summary: '手动运行不受自动开关影响' })
        return
      }
      yield { type: 'text-delta', index: 0, text: '完成。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, true, 'memory')

    await runtime.adminDreamingControl('workspace-manual-a', 'start')
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 3000 })

    // Disable autoEnabled from workspace B while workspace A runs manually.
    await runtime.adminUpdateDreamingSettings('workspace-manual-b', { autoEnabled: false })
    expect(aborted).toBe(false)
    const during = await runtime.adminDreamingStatus('workspace-manual-a') as { run?: { status?: string } }
    expect(during.run?.status).toBe('running')

    release()
    await vi.waitFor(async () => {
      const done = await runtime.adminDreamingStatus('workspace-manual-a') as { run?: { status?: string } }
      expect(done.run?.status).toBe('completed')
    }, { timeout: 3000 })
    expect(aborted).toBe(false)

    // Also verify a previously auto-started run that the user explicitly resumes is treated as manual
    // and is not interrupted when workspace B later disables autoEnabled.
    await runtime.adminUpdateDreamingSettings('workspace-manual-b', { autoEnabled: true })
    await wsA.memory.reloadFromStorage()
    await wsA.memory.appendTurn({ user: '第二批记忆，用于验证手动继续边界', assistant: '已记录。' })
    const autoRun = await wsA.memory.startMemoryDreaming('seed-auto', 'automatic', {}, true)
    expect(autoRun?.trigger).toBe('automatic')
    await wsA.memory.dreaming({ kind: 'suspend', id: autoRun!.id, owner: 'seed-auto', epoch: autoRun!.epoch, reason: '手动暂停等待继续' })

    let resumedEntered = false
    let resumedAborted = false
    let releaseResumed!: () => void
    const runtime2 = runtimeFor(wsA.database, async () => { throw new Error('legacy') })
    let resumedRequests = 0
    await nativeHost(runtime2, wsA.directory, async function* (options) {
      resumedRequests += 1
      if (resumedRequests === 1) {
        resumedEntered = true
        await new Promise<void>(resolve => {
          releaseResumed = resolve
          options.signal.addEventListener('abort', () => { resumedAborted = true; resolve() }, { once: true })
        })
        if (options.signal.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted' } }
          return
        }
        yield* nativeCall('dreaming_finish', { summary: '手动继续完成' })
        return
      }
      yield { type: 'text-delta', index: 0, text: '完成。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, true, 'memory')

    await runtime2.adminDreamingControl('workspace-manual-a', 'resume', autoRun!.id)
    await vi.waitFor(() => expect(resumedEntered).toBe(true), { timeout: 3000 })
    await runtime2.adminUpdateDreamingSettings('workspace-manual-b', { autoEnabled: false })
    expect(resumedAborted).toBe(false)
    releaseResumed()
    await vi.waitFor(async () => {
      const done = await runtime2.adminDreamingStatus('workspace-manual-a') as { run?: { status?: string } }
      expect(done.run?.status).toBe('completed')
    }, { timeout: 3000 })
    expect(resumedAborted).toBe(false)
  })

  it('disabling autoEnabled from another runtime instance stops an active automatic run in workspace A', async () => {
    const wsA = await fixture(2, '跨实例停机测试', 'workspace-cross-a')
    const wsB = await StrataGate.open({
      database: wsA.database,
      namespace: 'workspace-cross-b',
      blockTurnSize: 1,
      disableElementProjection: true,
      summarizer: async () => ({ l0Title: 'B', l0Tags: [], l1Summary: 'B', l2Keypoints: [], shouldExtract: false }),
    })
    cleanups.push(async () => { await wsB.close() })
    await wsB.appendTurn({ user: '工作区 B', assistant: '收到。' })
    await new Promise(resolve => setTimeout(resolve, 20))
    await wsA.memory.appendTurn({ user: '工作区 A 最近活跃', assistant: '已记录。' })

    const runtimeA = runtimeFor(wsA.database, async () => { throw new Error('legacy') })
    const runtimeB = runtimeFor(wsA.database, async () => { throw new Error('legacy') })
    cleanups.push(async () => { await runtimeB.close() })

    let requests = 0
    let firstAborted = false
    let entered = 0
    await nativeHost(runtimeA, wsA.directory, async function* (options) {
      requests += 1
      entered = requests
      await new Promise<void>(resolve => {
        options.signal.addEventListener('abort', () => {
          firstAborted = true
          resolve()
        }, { once: true })
      })
      yield { type: 'finish', reason: { kind: options.signal.aborted ? 'aborted' : 'stop' } }
    }, true, 'memory')

    const internalA = runtimeA as unknown as { lastMainActivity: number; checkAutomaticDreaming(now: number): Promise<void> }
    const t0 = Date.now()
    internalA.lastMainActivity = t0
    await internalA.checkAutomaticDreaming(t0 + DREAMING_IDLE_TIME)
    await vi.waitFor(() => expect(entered).toBe(1), { timeout: 3000 })

    await runtimeB.adminUpdateDreamingSettings('workspace-cross-b', { autoEnabled: false })
    await vi.waitFor(() => expect(firstAborted).toBe(true), { timeout: 3000 })
    await vi.waitFor(async () => {
      const status = await runtimeA.adminDreamingStatus('workspace-cross-a') as { run?: { status?: string; reason?: string } }
      expect(status.run?.status).toBe('paused')
      expect(status.run?.reason).toContain('已关闭自动 Dreaming')
    }, { timeout: 3000 })
    expect(requests).toBe(1)
  })

  it('disabling autoEnabled via an external SQLite write stops an active automatic run in workspace A', async () => {
    const wsA = await fixture(2, '跨进程停机测试', 'workspace-ext-a')
    const runtimeA = runtimeFor(wsA.database, async () => { throw new Error('legacy') })

    let requests = 0
    let aborted = false
    let entered = false
    await nativeHost(runtimeA, wsA.directory, async function* (options) {
      requests += 1
      entered = true
      await new Promise<void>(resolve => {
        options.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
      })
      yield { type: 'finish', reason: { kind: options.signal.aborted ? 'aborted' : 'stop' } }
    }, true, 'memory')

    const internalA = runtimeA as unknown as { lastMainActivity: number; checkAutomaticDreaming(now: number): Promise<void> }
    const t0 = Date.now()
    internalA.lastMainActivity = t0
    await internalA.checkAutomaticDreaming(t0 + DREAMING_IDLE_TIME)
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 3000 })
    expect(aborted).toBe(false)

    const externalDb = new DatabaseSync(wsA.database, { timeout: 5000 })
    try {
      externalDb.exec(`
        CREATE TABLE IF NOT EXISTS stratagate_dsh_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `)
      externalDb.prepare(`
        INSERT INTO stratagate_dsh_settings (key, value, updated_at)
        VALUES ('dreamingSettings', ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(JSON.stringify({ autoEnabled: false, dailyTokenBudget: 5_000_000, dailyLettersEnabled: true }), new Date().toISOString())
    } finally {
      externalDb.close()
    }

    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 4000 })
    await vi.waitFor(async () => {
      const status = await runtimeA.adminDreamingStatus('workspace-ext-a') as { run?: { status?: string; reason?: string } }
      expect(status.run?.status).toBe('paused')
      expect(status.run?.reason).toContain('已关闭自动 Dreaming')
    }, { timeout: 4000 })
    expect(requests).toBe(1)
  })

  it('disabling dailyLettersEnabled or lowering dailyTokenBudget from workspace B aborts active work in workspace A', async () => {
    const yesterday = new Date('2026-11-23T06:00:00.000Z')
    const wsA = await fixture(1, '昨天在工作区 A 的重要讨论', 'workspace-global-a', () => yesterday)
    const wsB = await StrataGate.open({
      database: wsA.database,
      namespace: 'workspace-global-b',
      blockTurnSize: 1,
      disableElementProjection: true,
      now: () => yesterday,
      summarizer: async () => ({ l0Title: 'B', l0Tags: [], l1Summary: 'B', l2Keypoints: [], shouldExtract: false }),
    })
    cleanups.push(async () => { await wsB.close() })
    await wsB.appendTurn({ user: '昨天在工作区 B 的讨论', assistant: '收到。' })

    let letterStarted = false
    let letterAborted = false
    let letterCalls = 0
    const writeDailyLetter = vi.fn(async () => {
      letterCalls += 1
      letterStarted = true
      await new Promise<void>(() => {})
      return { title: '不应落盘', paragraphs: ['不应落盘'], signature: 'StrataGate' }
    })
    const step = vi.fn(async () => {
      await new Promise<void>(() => {})
      return { tool: 'finish', args: {} }
    })
    const runtime = runtimeFor(wsA.database, step, true, writeDailyLetter)
    const internal = runtime as unknown as {
      dreamingScope: DreamingRun['scope']
      checkDreamingLetters(now: number): Promise<void> | undefined
    }
    internal.dreamingScope = 'memory'
    cleanups.push(async () => { await runtime.close() })

    // Part 1: Turning off dailyLettersEnabled from workspace B aborts in-flight letter generation in workspace A and releases claim.
    const origRunDetached = (runtime as unknown as { models: { runDetached: (...args: any[]) => Promise<any> } }).models.runDetached
    ;(runtime as unknown as { models: { runDetached: (...args: any[]) => Promise<any> } }).models.runDetached = (id: string, operation: () => Promise<unknown>, signal?: AbortSignal) => {
      signal?.addEventListener('abort', () => { if (id.startsWith('stratagate-letter:')) letterAborted = true }, { once: true })
      return origRunDetached(id, operation, signal)
    }
    const completed = (await wsA.memory.startMemoryDreaming('letter', 'automatic', {}))!
    await wsA.memory.dreaming({ kind: 'finish-unit', ...claim(completed), letterTimeZone: 'UTC' })
    const letterPromise = internal.checkDreamingLetters(Date.parse('2026-11-24T06:00:00.000Z'))
    await vi.waitFor(() => expect(letterStarted).toBe(true), { timeout: 3000 })
    await runtime.adminUpdateDreamingSettings('workspace-global-b', { dailyLettersEnabled: false })
    await letterPromise
    expect(letterAborted).toBe(true)
    expect(letterCalls).toBe(1)
    expect(runtime.adminDailyLetter('workspace-global-a', '2026-11-23')).toBeNull()
    expect(runtime.adminDailyLetter('workspace-global-b', '2026-11-23')).toBeNull()

    // Part 2: Lowering dailyTokenBudget in workspace B below already-spent tokens aborts running Dreaming in workspace A.
    await runtime.adminDreamingControl('workspace-global-a', 'start')
    await vi.waitFor(() => expect(step).toHaveBeenCalledTimes(1), { timeout: 3000 })
    runtime.diagnostics.record({ namespace: 'workspace-global-a', stage: 'dreamingStep' }, { modelCalls: 1, totalTokens: 200_000, totalTokenCalls: 1 })
    await runtime.adminUpdateDreamingSettings('workspace-global-b', { dailyTokenBudget: 100_000 })
    await vi.waitFor(async () => {
      const status = await runtime.adminDreamingStatus('workspace-global-a') as { run?: { status?: string; reason?: string } }
      expect(status.run?.status).toBe('paused')
      expect(status.run?.reason).toContain('今日已达上限')
    }, { timeout: 3000 })
    expect(step).toHaveBeenCalledTimes(1)
  })

  it('surfaces unassignedEvents in memory tools, supports merge-chapters, and assigns scattered events into sections', async () => {
    const f = await fixture(2, 'StrataGate Dreaming 目录整理与碎片合并。', 'dreaming-merge-chapters')
    const extra = await f.memory.addEvent({
      title: 'StrataGate Dreaming 提示词优化',
      summary: '同项目碎片章节待并入主章。',
      sourceBlockId: f.block.id,
      sourceMessageIds: [f.block.l5Raw[0]!.id],
    })
    const snapshot = f.memory.exportSnapshot()
    const primary = snapshot.memoryTopicState!.topics.find(topic => !topic.invalidated)!
    primary.title = 'StrataGate 开发'
    primary.sections = [{ id: 'sec-main', title: '核心机制', sourceEventIds: [f.events[0]!.id] }]
    primary.sourceEventIds = [f.events[0]!.id, f.events[1]!.id]
    snapshot.memoryTopicState!.topics.push({
      ...structuredClone(primary),
      id: 'topic_fragment_sg',
      title: 'StrataGate 与 Dreaming 专题',
      description: '碎片分支章',
      sourceEventIds: [extra.id],
      sections: [{ id: 'sec-frag', title: '提示词实验', sourceEventIds: [extra.id] }],
      overview: [],
    })
    await f.memory.close()
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const storage = new SqliteStorage({ filename: f.database })
    try {
      const loaded = await storage.load(f.namespace)
      await storage.save(f.namespace, snapshot, loaded?.revision ?? 0)
    } finally {
      await storage.close()
    }
    const memory = await f.reopen()

    let run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
    const listed = await dreamingTool(memory, run, { tool: 'memory_list_topics', args: {} })
    expect((listed.result as any).topics.find((t: any) => t.id === primary.id)?.unassignedEventCount).toBe(1)
    const expanded = await dreamingTool(memory, run, { tool: 'memory_expand_topic', args: { id: primary.id } })
    expect((expanded.result as any).unassignedEvents).toEqual([
      expect.objectContaining({ id: f.events[1]!.id }),
    ])

    run = await memory.dreaming({
      ...claim(run),
      kind: 'apply',
      topicId: primary.id,
      operations: [
        { kind: 'merge-chapters', fromTopicIds: ['topic_fragment_sg'] },
        { kind: 'move-events', eventIds: [f.events[1]!.id], title: '其他与杂项' },
      ],
    })
    const reopened = await f.reopen()
    const chapters = reopened.listMemoryTopics().filter(topic => !topic.isFallback)
    expect(chapters.map(topic => topic.id)).toEqual([primary.id])
    const merged = reopened.getMemoryTopic(primary.id)!
    expect(merged.sourceEventIds).toEqual(expect.arrayContaining([f.events[0]!.id, f.events[1]!.id, extra.id]))
    expect(merged.sections?.map(sec => sec.title)).toEqual(expect.arrayContaining(['核心机制', '提示词实验', '其他与杂项']))
  })

  it('creates chapters with initial sections in memory scope and requires raw reads before deleting an Event', async () => {
    let tick = Date.parse('2026-11-21T08:00:00Z')
    const f = await fixture(0, '原始聊天：项目确认使用 SQLite 存储。', 'dreaming-delete-raw-check', () => new Date(tick += 1000))
    const rawMsgId = f.block.l5Raw[0]!.id
    const eventA = await f.memory.addEvent({
      title: '存储选型确认',
      summary: '确认使用 SQLite 存储。',
      sourceBlockId: f.block.id,
      sourceMessageIds: [rawMsgId],
      scope: 'project',
      temporal: { happenedStart: '2026-11-21T08:00:00Z' },
    })
    const eventB = await f.memory.addEvent({
      title: 'SQLite 存储补充',
      summary: '同日不同 scope 的重复记录。',
      sourceBlockId: f.block.id,
      sourceMessageIds: [rawMsgId],
      scope: 'user',
      temporal: { happenedStart: '2026-11-21T10:30:00Z' },
    })
    const eventC = await f.memory.addEvent({
      title: '错误提取的废卡',
      summary: '疑似提取有误。',
      sourceBlockId: f.block.id,
      sourceMessageIds: [rawMsgId],
    })

    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const readSource = async (kind: string, id: string) => {
      const action = { tool: 'dreaming_read', args: { kind, id } }
      const { result, evidenceIds } = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...action, result }, evidenceIds, estimatedTokens: 0 })
    }
    await readSource('event', eventA.id)
    await readSource('event', eventB.id)
    await readSource('event', eventC.id)

    // Merge across scopes on the same day succeeds without raw message reads.
    await f.memory.editDreamingEvent(claim(run), {
      kind: 'merge',
      id: eventA.id,
      otherIds: [eventB.id],
      title: 'SQLite 存储选型',
      summary: '确认使用 SQLite 存储并整合同日补充记录。',
    })
    // Auto-Dream: deleting an Event without reading its raw sourceMessageIds succeeds with a non-blocking warning and snapshot.
    const deleted = await f.memory.editDreamingEvent(claim(run), {
      kind: 'delete',
      id: eventC.id,
      reason: '重复冗余提取，可凭快照恢复',
    })
    expect(deleted.saved).toBe(true)
    expect(deleted.unreadSourceMessageIds).toEqual([rawMsgId])
    expect(deleted.warning).toContain(rawMsgId)
    run = await f.memory.dreaming({
      ...claim(run),
      kind: 'apply',
      operations: [{
        kind: 'create-chapter',
        title: '新建专题章',
        description: '验证建章直接带小节',
        eventIds: [eventA.id],
        sections: [{ title: '存储架构', sourceEventIds: [eventA.id] }],
      }],
    })
    const created = f.memory.listMemoryTopics().find(t => t.title === '新建专题章')!
    expect(created.sections).toEqual([expect.objectContaining({ title: '存储架构', sourceEventIds: [eventA.id] })])
  })

  it('auto-injects directoryOverview into memory payload and returns section-grouped memory_expand_topic with full section overviews', async () => {
    const f = await fixture(2, 'StrataGate 版本演进与目录整理。', 'dreaming-directory-overview')
    const snapshot = f.memory.exportSnapshot()
    const primary = snapshot.memoryTopicState!.topics.find(topic => !topic.invalidated)!
    primary.title = 'StrataGate 开发'
    primary.sections = [{ id: 'sec-rel', title: '版本发布与安装', sourceEventIds: [f.events[0]!.id] }]
    primary.sourceEventIds = [f.events[0]!.id, f.events[1]!.id]
    primary.overview = Array.from({ length: 14 }, (_, idx) => ({
      kind: 'history' as const,
      title: '版本发布与安装',
      text: `第 ${idx + 1} 段版本流水记录，长度测试内容。`,
      sourceEventIds: [f.events[0]!.id],
    }))
    await f.memory.close()
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const storage = new SqliteStorage({ filename: f.database })
    try {
      const loaded = await storage.load(f.namespace)
      await storage.save(f.namespace, snapshot, loaded?.revision ?? 0)
    } finally {
      await storage.close()
    }
    const memory = await f.reopen()
    let run = (await memory.startMemoryDreaming('owner', 'manual', {}))!

    const payload = dreamingPayload(memory, run) as any
    expect(payload.directoryOverview.totalChapters).toBe(1)
    expect(payload.directoryOverview.chapters[0]).toMatchObject({
      id: primary.id,
      title: 'StrataGate 开发',
      eventCount: 2,
      unassignedCount: 1,
      sections: [expect.objectContaining({
        title: '版本发布与安装',
        eventCount: 1,
        overviewCount: 14,
        needsOverviewCondense: true,
      })],
    })
    expect(payload.directoryOverview.chapters[0].sections[0].overviewChars).toBeGreaterThan(200)

    const listed = await dreamingTool(memory, run, { tool: 'memory_list_topics', args: {} })
    expect((listed.result as any).topics[0].sections).toEqual([
      expect.objectContaining({ title: '版本发布与安装', eventCount: 1, overviewCount: 14, needsOverviewCondense: true }),
    ])

    const action = { tool: 'memory_expand_topic', args: { id: primary.id, section: '版本发布与安装' } }
    const expanded = await dreamingTool(memory, run, action)
    const expandedResult = expanded.result as any
    const unified = await dreamingTool(memory, run, { tool: 'dreaming_read', args: { kind: 'topic', id: primary.id, limit: 20 } })
    expect((unified.result as any).sections.items).toHaveLength(1)
    await expect(dreamingTool(memory, run, { tool: 'dreaming_read', args: { kind: 'topic', id: primary.id, limit: 21 } })).rejects.toThrow(/0 to 20/)
    expect(expandedResult.chapterEvents).toBeUndefined()
    expect(expandedResult.sections.items).toHaveLength(1)
    expect(expandedResult.sections.items[0].overview).toHaveLength(14)
    expect(expandedResult.sections.items[0].needsOverviewCondense).toBe(true)
    expect(expandedResult.sections.items[0].events).toEqual([
      expect.objectContaining({ id: f.events[0]!.id }),
    ])
    expect(expandedResult.unassignedEvents).toEqual([
      expect.objectContaining({ id: f.events[1]!.id }),
    ])

    run = await memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...action, result: expandedResult }, evidenceIds: expanded.evidenceIds, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(0)

    run = await memory.dreaming({
      ...claim(run),
      kind: 'apply',
      topicId: primary.id,
      operations: [{
        kind: 'set-overview',
        title: '版本发布与安装',
        entries: [{ kind: 'history', text: '已完成多轮版本打包与桌面端验证。', sourceEventIds: [f.events[0]!.id] }],
      }],
    })
    const condensedPayload = dreamingPayload(memory, run) as any
    expect(condensedPayload.directoryOverview.chapters[0].sections[0].needsOverviewCondense).toBeUndefined()
    expect(condensedPayload.directoryOverview.chapters[0].sections[0].overviewCount).toBe(1)
  })

  it('supports unique short event id prefixes, exposes event status/supersededBy, prevents merge-chapters section.id collisions, and emits lossless raw search JSON', async () => {
    const f = await fixture(2, 'StrataGate 架构机制与版本整理。', 'dreaming-four-fixes')
    const rawMsgId = f.block.l5Raw[0]!.id
    const supersededCard = f.events[0]!
    const activeCard = f.events[1]!
    const extraCard = await f.memory.addEvent({
      title: '第二章架构决策',
      summary: '来自另一章的架构与配置决策。',
      sourceBlockId: f.block.id,
      sourceMessageIds: [rawMsgId],
    })
    const snapshot = f.memory.exportSnapshot()
    // Mark event[0] superseded by event[1] and null out threadId + add emoji right on the 1500-char boundary on a raw message.
    const storedSuperseded = snapshot.events.find(e => e.id === supersededCard.id)!
    storedSuperseded.status = 'superseded'
    storedSuperseded.supersededBy = activeCard.id
    const { memoryTopicEventFingerprint } = await import('@diqier/stratagate')
    const supersededFp = memoryTopicEventFingerprint(storedSuperseded)
    const activeFp = memoryTopicEventFingerprint(snapshot.events.find(e => e.id === activeCard.id)!)
    const extraFp = memoryTopicEventFingerprint(snapshot.events.find(e => e.id === extraCard.id)!)
    const rawMessage = snapshot.blocks[0]!.l5Raw[0]!
    delete rawMessage.threadId
    rawMessage.content = `${'a'.repeat(1499)}🚀尾段关键词`
    const primary = snapshot.memoryTopicState!.topics.find(topic => !topic.invalidated)!
    const sharedSectionId = 'section:colliding-id-test'
    primary.title = 'StrataGate 主章'
    primary.sourceEventIds = [supersededCard.id, activeCard.id]
    primary.sourceVersions = { [supersededCard.id]: supersededFp, [activeCard.id]: activeFp }
    primary.dependencyVersions = { [supersededCard.id]: supersededFp, [activeCard.id]: activeFp }
    primary.sections = [
      { id: sharedSectionId, title: '架构、机制与设计基调', sourceEventIds: [supersededCard.id] },
    ]
    primary.overview = []
    snapshot.memoryTopicState!.topics.push({
      id: 'topic_secondary_merge',
      title: 'StrataGate 碎片章',
      description: '待合并章节',
      sourceEventIds: [extraCard.id],
      sourceVersions: { [extraCard.id]: extraFp },
      dependencyVersions: { [extraCard.id]: extraFp },
      sections: [
        { id: sharedSectionId, title: '架构与配置决策', sourceEventIds: [extraCard.id] },
      ],
      overview: [],
      projectorVersion: primary.projectorVersion,
      invalidated: false,
      dreamingManaged: true,
      createdAt: primary.createdAt,
      updatedAt: primary.updatedAt,
    })
    snapshot.memoryTopicState!.projectedVersions[supersededCard.id] = supersededFp
    snapshot.memoryTopicState!.projectedVersions[activeCard.id] = activeFp
    snapshot.memoryTopicState!.projectedVersions[extraCard.id] = extraFp
    await f.memory.close()
    const { SqliteStorage } = await import('@diqier/stratagate/sqlite')
    const storage = new SqliteStorage({ filename: f.database })
    try {
      const loaded = await storage.load(f.namespace)
      await storage.save(f.namespace, snapshot, loaded?.revision ?? 0)
    } finally {
      await storage.close()
    }
    const memory = await f.reopen()
    let run = (await memory.startMemoryDreaming('owner', 'manual', {}))!

    // 1. dreaming_read(kind="event") resolves unique 12-char short prefix and advances checkpoint.
    const shortPrefix = activeCard.id.slice(0, 12)
    const readAction = { tool: 'dreaming_read', args: { kind: 'event', id: shortPrefix } }
    const readOut = await dreamingTool(memory, run, readAction)
    expect((readOut.result as any).id).toBe(activeCard.id)
    run = await memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...readAction, result: readOut.result }, evidenceIds: readOut.evidenceIds, estimatedTokens: 0 })
    expect(run.idleCalls).toBe(0)

    // 2. memory_expand_topic & dreaming_search(kind="events") expose status and supersededBy.
    const expandedBefore = (await dreamingTool(memory, run, { tool: 'memory_expand_topic', args: { id: primary.id } })).result as any
    expect(expandedBefore.sections.items[0].events[0]).toMatchObject({
      id: supersededCard.id,
      status: 'superseded',
      supersededBy: activeCard.id,
    })
    expect(expandedBefore.unassignedEvents[0]).toMatchObject({
      id: activeCard.id,
      status: 'active',
    })
    const searchedEvents = (await dreamingTool(memory, run, { tool: 'dreaming_search', args: { kind: 'events', query: supersededCard.title } })).result as any
    const hitSuperseded = searchedEvents.items.find((item: any) => item.id === supersededCard.id)
    expect(hitSuperseded).toMatchObject({ status: 'superseded', supersededBy: activeCard.id })

    // 3. merge-chapters mints distinct section.id when source section.id collides with a differently titled section.
    run = await memory.dreaming({
      ...claim(run),
      kind: 'apply',
      topicId: primary.id,
      operations: [{ kind: 'merge-chapters', fromTopicIds: ['topic_secondary_merge'] }],
    })
    const mergedTopic = memory.listMemoryTopics().find(t => t.id === primary.id)!
    const sectionIds = (mergedTopic.sections ?? []).map(sec => sec.id)
    expect(new Set(sectionIds).size).toBe(2)
    const expandedMerged = (await dreamingTool(memory, run, { tool: 'memory_expand_topic', args: { id: primary.id } })).result as any
    expect(expandedMerged.sections.items.map((s: any) => s.title).sort()).toEqual(['架构、机制与设计基调', '架构与配置决策'])

    // Pre-existing colliding section.ids (from older merges) still render as distinct sections via memoryTopicSections.
    const { memoryTopicSections } = await import('../src/topics.js')
    const defensive = memoryTopicSections({
      sourceEventIds: [supersededCard.id, extraCard.id],
      sections: [
        { id: sharedSectionId, title: '架构、机制与设计基调', sourceEventIds: [supersededCard.id] },
        { id: sharedSectionId, title: '架构与配置决策', sourceEventIds: [extraCard.id] },
      ],
      overview: [],
    })
    expect(defensive.map(s => s.title).sort()).toEqual(['架构、机制与设计基调', '架构与配置决策'])

    // 4. dreaming_search(kind="raw") produces lossless JSON (null threadId, no lone surrogate split).
    const rawSearch = (await dreamingTool(memory, run, { tool: 'dreaming_search', args: { kind: 'raw', query: '尾段关键词' } })).result as any
    expect(rawSearch.items).toHaveLength(1)
    expect(rawSearch.items[0].threadId).toBeNull()
    expect(rawSearch.items[0].text.length).toBe(1499)
    expect(rawSearch).toEqual(JSON.parse(JSON.stringify(rawSearch)))
  })

  it('reminds the agent without blocking when creating or updating an Event with unread raw message sources', async () => {
    let tick = Date.parse('2026-11-22T09:00:00Z')
    const f = await fixture(0, '线程 A 的原始对话记录。', 'dreaming-unread-raw-reminder', () => new Date(tick += 1000))
    const blockA = (await f.memory.appendTurn({ threadId: 'thread-a', user: '线程 A 决定启用 WAL 模式。', assistant: '已记录。' })).sealedBlock!
    const msgA = blockA.l5Raw[0]!.id
    await f.memory.reserveUserMessage({
      id: 'open-unread-1',
      content: '这是一条留在 openMessages 里的未读消息正文，应当提醒 Agent 去查看。',
      threadId: 'thread-a',
    })
    await f.memory.reserveUserMessage({
      id: 'open-unread-2',
      content: '这是用于 update 追加引用的第二条未读原始消息正文。',
      threadId: 'thread-a',
    })
    await f.memory.reserveUserMessage({
      id: 'open-unread-3',
      content: '这是先完整读取后再追加引用的第三条原始消息正文。',
      threadId: 'thread-a',
    })
    const existingEvent = await f.memory.addEvent({
      title: '线程 A 启用 WAL',
      summary: '线程 A 决定启用 SQLite WAL。',
      scope: 'session',
      sourceBlockId: blockA.id,
      sourceMessageIds: [msgA],
      temporal: { threadId: 'thread-a', happenedStart: '2026-11-22T09:05:00Z' },
    })

    let run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const readTool = async (kind: string, id: string, extraArgs: Record<string, unknown> = {}) => {
      const action = { tool: 'dreaming_read', args: { kind, id, ...extraArgs } }
      const { result, evidenceIds } = await dreamingTool(f.memory, run, action)
      run = await f.memory.dreaming({ ...claim(run), kind: 'checkpoint', trace: { ...action, result }, evidenceIds, estimatedTokens: 0 })
      return result
    }

    // Creating an Event citing an unread openMessages ID succeeds and returns a reminder.
    const createdUnread = await f.memory.editDreamingEvent(claim(run), {
      kind: 'create',
      title: '未读 openMessages 建卡',
      summary: '尚未读正文但允许写入并返回提醒。',
      scope: 'session',
      sourceMessageIds: ['open-unread-1'],
    })
    expect(createdUnread.saved).toBe(true)
    expect(createdUnread.unreadSourceMessageIds).toEqual(['open-unread-1'])
    expect(createdUnread.warning).toContain('open-unread-1')
    expect(createdUnread.warning).toContain('dreaming_read(kind:"message")')

    // Partial read still triggers the reminder; completing the read clears it.
    await readTool('message', 'open-unread-1', { offset: 0, limit: 10 })
    const createdPartial = await f.memory.editDreamingEvent(claim(run), {
      kind: 'create',
      title: '仅读前 10 字建卡',
      summary: '未读完正文仍应提醒。',
      scope: 'session',
      sourceMessageIds: ['open-unread-1'],
    })
    expect(createdPartial.saved).toBe(true)
    expect(createdPartial.unreadSourceMessageIds).toEqual(['open-unread-1'])

    await readTool('message', 'open-unread-1', { offset: 10 })
    const createdRead = await f.memory.editDreamingEvent(claim(run), {
      kind: 'create',
      title: '已完整读取正文建卡',
      summary: '完整读取后不再提醒。',
      scope: 'session',
      sourceMessageIds: ['open-unread-1'],
    })
    expect(createdRead.saved).toBe(true)
    expect(createdRead.unreadSourceMessageIds).toBeUndefined()
    expect(createdRead.warning).toBeUndefined()

    // Update keeping existing citations emits no reminder; adding a new unread ID saves with reminder.
    await readTool('event', existingEvent.id)
    const updatedKeepSources = await f.memory.editDreamingEvent(claim(run), {
      kind: 'update',
      id: existingEvent.id,
      title: '线程 A 启用 WAL（仅润色）',
      summary: '沿用已有来源，不触发未读提醒。',
      sourceMessageIds: [msgA],
    })
    expect(updatedKeepSources.saved).toBe(true)
    expect(updatedKeepSources.unreadSourceMessageIds).toBeUndefined()
    expect(updatedKeepSources.warning).toBeUndefined()

    await readTool('event', existingEvent.id)
    const updatedWithUnread = await f.memory.editDreamingEvent(claim(run), {
      kind: 'update',
      id: existingEvent.id,
      title: '线程 A 启用 WAL（追加未读来源）',
      summary: '追加未读来源时放行但返回提醒。',
      sourceMessageIds: [msgA, 'open-unread-2'],
    })
    expect(updatedWithUnread.saved).toBe(true)
    expect(updatedWithUnread.unreadSourceMessageIds).toEqual(['open-unread-2'])
    expect(updatedWithUnread.warning).toContain('open-unread-2')

    // Reading the newly cited message beforehand clears the reminder on update.
    await readTool('event', existingEvent.id)
    await readTool('message', 'open-unread-3')
    const updatedWithRead = await f.memory.editDreamingEvent(claim(run), {
      kind: 'update',
      id: existingEvent.id,
      title: '线程 A 启用 WAL（追加已读来源）',
      summary: '已读新增来源，不返回提醒。',
      sourceMessageIds: [msgA, 'open-unread-2', 'open-unread-3'],
    })
    expect(updatedWithRead.saved).toBe(true)
    expect(updatedWithRead.unreadSourceMessageIds).toBeUndefined()
    expect(updatedWithRead.warning).toBeUndefined()
  })

  it('Auto-Dream: advances 4 phases (orient -> gather -> consolidate -> prune) and allows low-friction event mutations with pinned protection', async () => {
    const f = await fixture(2, '项目改用 Rust 实现。', 'auto-dream-phases')
    await f.memory.appendTurn({ threadId: 'phase-thread-2', user: '确认改用 Rust 实现核心引擎。', assistant: '收到。' })
    const blocks = f.memory.listBlocks()
    const msg1 = blocks[0]!.l5Raw[0]!.id
    const msg2 = blocks[1]!.l5Raw[0]!.id
    const evMain = await f.memory.addEvent({
      title: '后端语言选型',
      summary: '明天准备评估 Rust 方案。',
      quotes: ['用户原话：准备评估 Rust。'],
      temporal: { happenedStart: '2026-11-10' },
      sourceBlockId: blocks[0]!.id,
      sourceMessageIds: [msg1],
    })
    const evCrossDate = await f.memory.addEvent({
      title: '后端语言选型（补充）',
      summary: '确定改用 Rust 实现核心引擎。',
      temporal: { happenedStart: '2026-11-12' },
      sourceBlockId: blocks[1]!.id,
      sourceMessageIds: [msg2],
    })
    const evOldSameDay = await f.memory.addEvent({
      title: '旧方案 A',
      summary: '早先考虑方案 A。',
      temporal: { happenedStart: '2026-11-12' },
      sourceBlockId: blocks[0]!.id,
      sourceMessageIds: [msg1],
    })
    const evNewSameDay = await f.memory.addEvent({
      title: '新方案 B',
      summary: '同日切换为方案 B。',
      temporal: { happenedStart: '2026-11-12' },
      sourceBlockId: blocks[1]!.id,
      sourceMessageIds: [msg2],
    })
    const evPinned = await f.memory.addEvent({
      title: '置顶事实',
      summary: '用户置顶不可误删。',
      sourceBlockId: blocks[0]!.id,
      sourceMessageIds: [msg1],
    })
    await f.memory.pinEvent(evPinned.id, true)
    const evOrphan = await f.memory.addEvent({
      title: '孤立空卡',
      summary: '待清理。',
      sourceBlockId: blocks[0]!.id,
      sourceMessageIds: [msg1],
    })

    const run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const runClaim = claim(run)
    expect(run.phase).toBe('orient')
    expect((dreamingPayload(f.memory, run) as any).phase).toBe('orient')

    // Gather phase on dreaming_read
    const gathered = await f.memory.dreaming({
      ...runClaim,
      kind: 'checkpoint',
      estimatedTokens: 100,
      trace: {
        tool: 'dreaming_read',
        args: { kind: 'event', id: evMain.id },
        result: { content: '...', contentVersion: 'v1', offset: 0, nextOffset: null },
      },
    })
    expect(gathered.phase).toBe('gather')

    // Consolidate phase: low-friction update WITHOUT reading evCrossDate / evOldSameDay / evOrphan
    await f.memory.editDreamingEvent(runClaim, {
      kind: 'update',
      id: evMain.id,
      summary: '2026-11-11 决定评估并改用 Rust 方案。',
    })
    expect(f.memory.exportSnapshot().memoryTopicState?.dreaming?.phase).toBe('consolidate')
    expect(f.memory.listEvents().find(card => card.id === evMain.id)).toMatchObject({
      title: '后端语言选型',
      summary: '2026-11-11 决定评估并改用 Rust 方案。',
      quotes: ['用户原话：准备评估 Rust。'],
    })

    // Tolerant cross-date merge succeeds without prior read ticket
    await f.memory.editDreamingEvent(runClaim, {
      kind: 'merge',
      id: evMain.id,
      otherIds: [evCrossDate.id],
      summary: '确认改用 Rust 实现核心引擎。',
    })
    expect(f.memory.listEvents().some(card => card.id === evCrossDate.id)).toBe(false)

    // Tolerant same-day supersede succeeds, and status:'active' can undo superseded
    await f.memory.editDreamingEvent(runClaim, {
      kind: 'supersede',
      id: evNewSameDay.id,
      otherIds: [evOldSameDay.id],
      reason: '同日从方案 A 切换为方案 B。',
    })
    expect(f.memory.listEvents().find(card => card.id === evOldSameDay.id)).toMatchObject({
      status: 'superseded',
      supersededBy: evNewSameDay.id,
    })
    await f.memory.editDreamingEvent(runClaim, {
      kind: 'update',
      id: evOldSameDay.id,
      status: 'active',
    })
    expect(f.memory.listEvents().find(card => card.id === evOldSameDay.id)?.status).toBe('active')
    expect(f.memory.listEvents().find(card => card.id === evOldSameDay.id)?.supersededBy).toBeFalsy()

    // Pinned cards are protected from delete and absorption in merge
    await expect(f.memory.editDreamingEvent(runClaim, { kind: 'delete', id: evPinned.id, reason: '误删测试' })).rejects.toThrow(/pinned/i)
    await expect(f.memory.editDreamingEvent(runClaim, { kind: 'merge', id: evMain.id, otherIds: [evPinned.id] })).rejects.toThrow(/pinned/i)

    // Unpinned card can be deleted without read ticket
    await f.memory.editDreamingEvent(runClaim, { kind: 'delete', id: evOrphan.id, reason: '无用空卡' })
    expect(f.memory.listEvents().some(card => card.id === evOrphan.id)).toBe(false)

    // Prune phase on finish-unit
    const finished = await f.memory.dreaming({ ...runClaim, kind: 'finish-unit' })
    expect(finished.status).toBe('completed')
    expect(finished.phase).toBe('prune')
  })

  it('Auto-Dream: direct dreaming_directory overview rewrite skips Topic Projector for rewritten events while untouched edited events still re-project', async () => {
    const f = await fixture(2, '话题概要维护测试。', 'auto-dream-direct-overview')
    await f.memory.appendTurn({ threadId: 'overview-thread-2', user: '外围工具准备升级。', assistant: '收到。' })
    const blocks = f.memory.listBlocks()
    const evRewritten = await f.memory.addEvent({
      title: '核心架构重构',
      summary: '初版摘要。',
      sourceBlockId: blocks[0]!.id,
      sourceMessageIds: [blocks[0]!.l5Raw[0]!.id],
    })
    const evUntouched = await f.memory.addEvent({
      title: '外围工具升级',
      summary: '初版外围摘要。',
      sourceBlockId: blocks[1]!.id,
      sourceMessageIds: [blocks[1]!.l5Raw[0]!.id],
    })
    const job = (await f.memory.claimNextTopicProjection())!
    const projected = await f.memory.completeTopicProjection(job.jobId, {
      topics: [{
        title: '系统架构',
        description: '架构与工具',
        sourceEventIds: [evRewritten.id, evUntouched.id],
        sections: [
          { title: '演进', sourceEventIds: [evRewritten.id] },
          { title: '外围工具', sourceEventIds: [evUntouched.id] },
        ],
        overview: [
          { kind: 'decision', title: '演进', text: '旧的核心架构描述。', sourceEventIds: [evRewritten.id] },
          { kind: 'change', title: '外围工具', text: '旧的外围工具描述。', sourceEventIds: [evUntouched.id] },
        ],
      }],
    })
    const topicId = projected.topicIds[0]!

    const run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const runClaim = claim(run)
    await f.memory.editDreamingEvent(runClaim, { kind: 'update', id: evRewritten.id, summary: '已全面迁移到 Auto-Dream 四阶段。' })
    await f.memory.editDreamingEvent(runClaim, { kind: 'update', id: evUntouched.id, summary: '外围工具升级到 2.0。' })

    // Directly rewrite overview for evRewritten WITHOUT calling dreaming_read first
    const version = f.memory.getDreamingTopicVersion(topicId)!
    const applied = await f.memory.dreaming({
      ...runClaim,
      kind: 'apply',
      topicId,
      topicVersion: version,
      operations: [{
        kind: 'set-overview',
        title: '演进',
        entries: [
          { kind: 'decision', text: 'Dreaming 直接改写后的核心架构概要。', sourceEventIds: [evRewritten.id] },
        ],
      }],
    })
    expect(applied.phase).toBe('prune')
    await f.memory.dreaming({ ...runClaim, kind: 'finish-unit' })

    // Background Topic Projector should skip evRewritten (directly rewritten by Dreaming) and only project evUntouched
    const nextJob = await f.memory.claimNextTopicProjection()
    expect(nextJob).not.toBeNull()
    expect(nextJob!.events.map(event => event.id)).toEqual([evUntouched.id])
    expect(nextJob!.events.map(event => event.id)).not.toContain(evRewritten.id)
  })

  it('Auto-Dream: records pre-mutation event snapshots and supports single-item & full-run rollback via HTTP API', async () => {
    const f = await fixture(2, '快照与回滚测试。', 'auto-dream-rollback')
    const block = f.memory.listBlocks()[0]!
    const ev1 = await f.memory.addEvent({
      title: '项目代号 Polaris',
      summary: '初始摘要：项目代号定为 Polaris。',
      quotes: ['项目代号定为 Polaris。'],
      sourceBlockId: block.id,
      sourceMessageIds: [block.l5Raw[0]!.id],
    })
    const ev2 = await f.memory.addEvent({
      title: '待删事件',
      summary: '准备被 Dreaming 删除后再恢复。',
      sourceBlockId: block.id,
      sourceMessageIds: [block.l5Raw[0]!.id],
    })
    const agentCard = await f.memory.recordAgentEvent({
      content: '主动记忆卡：保留原池位置。',
      category: 'fact',
      threadId: 't-rb',
    })

    const run = (await f.memory.startMemoryDreaming('owner', 'manual', {}))!
    const runClaim = claim(run)
    await f.memory.editDreamingEvent(runClaim, { kind: 'update', id: ev1.id, title: '项目代号改名', summary: '被 Dreaming 改写的摘要。' })
    await f.memory.editDreamingEvent(runClaim, { kind: 'delete', id: ev2.id, reason: '测试误删恢复' })
    await f.memory.editDreamingEvent(runClaim, { kind: 'delete', id: agentCard.eventId!, reason: '测试 agentEvents 池恢复' })
    const created = await f.memory.editDreamingEvent(runClaim, {
      kind: 'create',
      title: 'Dreaming 新建事件',
      summary: '整轮撤销时应被移除。',
      sourceMessageIds: [block.l5Raw[0]!.id],
    })
    await f.memory.dreaming({ ...runClaim, kind: 'finish-unit' })

    const runtime = runtimeFor(f.database, async () => ({ tool: 'finish', args: {} }), true)
    cleanups.push(async () => { await runtime.close() })

    // GET /api/stratagate/dreaming returns recentRuns with 4 revertible snapshots
    const status = await runtime.adminDreamingStatus(f.namespace) as any
    expect(status.recentRuns).toHaveLength(1)
    expect(status.recentRuns[0]).toMatchObject({ runId: run.id, totalCount: 4, revertibleCount: 4 })
    expect(status.run.changes.items.filter((item: any) => item.canRevert)).toHaveLength(4)

    const callPost = async (payload: Record<string, unknown>) => {
      let body = ''
      const res = { statusCode: 0, setHeader: () => {}, end: (chunk?: string) => { body = String(chunk ?? '') } }
      const raw = JSON.stringify(payload)
      const req = {
        method: 'POST',
        url: `/api/stratagate/dreaming?namespace=${encodeURIComponent(f.namespace)}&action=revert`,
        headers: { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() { yield Buffer.from(raw) },
      }
      await handleAdminRequest(runtime, req as never, res as never)
      return { statusCode: res.statusCode, json: JSON.parse(body) }
    }

    // Single-item revert restores deleted ev2
    const deleteSnap = status.recentRuns[0].items.find((item: any) => item.id === ev2.id)
    expect(deleteSnap).toBeDefined()
    const single = await callPost({ runId: run.id, changeId: deleteSnap.changeId })
    expect(single.statusCode).toBe(200)
    expect(single.json.revert.revertedCount).toBe(1)
    expect(single.json.dreaming.recentRuns[0].revertibleCount).toBe(3)
    let reopened = await f.reopen()
    expect(reopened.listEvents().find(card => card.id === ev2.id)).toMatchObject({ title: '待删事件' })

    // Full-run revert restores ev1, restores agentCard to agentEvents pool, and removes created
    const full = await callPost({ runId: run.id })
    expect(full.statusCode).toBe(200)
    expect(full.json.revert.revertedCount).toBe(3)
    expect(full.json.dreaming.recentRuns[0].revertibleCount).toBe(0)
    reopened = await f.reopen()
    expect(reopened.listEvents().find(card => card.id === ev1.id)).toMatchObject({
      title: '项目代号 Polaris',
      summary: '初始摘要：项目代号定为 Polaris。',
      quotes: ['项目代号定为 Polaris。'],
    })
    expect(reopened.listAllEvents().some(card => card.id === created.id)).toBe(false)
    expect(reopened.exportSnapshot().agentEvents.some(card => card.id === agentCard.eventId)).toBe(true)
  })
})
