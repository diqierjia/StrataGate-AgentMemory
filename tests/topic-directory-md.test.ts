import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  DREAMING_AUTO_INTERVAL,
  DREAMING_IDLE_TIME,
  estimateTokens,
  memoryTopicEventFingerprint,
  legacyMemoryTopicEventFingerprint,
  discoverDreaming,
  MemoryTopicDirectory,
  StrataGate,
  type EventCard,
  type MemoryTopic,
  type MemoryTopicState,
} from '@diqier/stratagate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedConfig } from '../src/config.js'
import { DiagnosticsRecorder } from '../src/diagnostics.js'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import {
  TOPIC_DIRECTORY_MD_TOKEN_BUDGET,
  TopicDirectoryMdStore,
  TopicDirectoryMdConflictError,
  computeWarehouseEvents,
  createEventRefIndex,
  exportLegacyTopicsToDirectoryMd,
  filterDirectoryMdForVisibleEvents,
  formatShortEventRef,
  parseTopicDirectoryMd,
  resolveEventByIdOrShortPrefix,
} from '../src/topic-directory-md.js'
import { MEMORY_DIRECTORY_TOKEN_BUDGET, renderDirectoryMdContext } from '../src/topics.js'
import { handleAdminRequest, type WebResponse } from '../src/web.js'

const tempDirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix = 'sg-dir-md-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEvent(id: string, overrides: Partial<EventCard> = {}): EventCard {
  const createdAt = overrides.createdAt ?? '2026-12-20T10:00:00.000Z'
  return {
    id,
    title: `事件标题 ${id}`,
    summary: `事件详细内容 ${id}`,
    tags: [],
    quotes: [],
    sourceMessageIds: [],
    sourceBlockId: 'blk_1',
    temporal: {},
    scope: 'project',
    criticality: 'routine',
    status: 'active',
    supersededBy: null,
    weight: { mentionCount: 1, lastAdoptedTurn: 0, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    ...overrides,
  }
}

function makeConfig(database: string): ResolvedConfig {
  return {
    database,
    namespaceMode: 'project',
    namespacePrefix: 'dsh',
    globalNamespace: 'global',
    blockTurnSize: 1,
    blockDecayLambda: 0.3,
    ingestSubagents: false,
    maxOutputTokens: 2048,
  }
}

function makeModels(): DshModelBridge {
  return {
    run: async <T>(_session: Session, op: () => Promise<T>) => op(),
    runDetached: async <T>(_id: string, op: () => Promise<T>) => op(),
    isReady: () => false,
    onAdaptersUpdated: () => () => {},
    summarizer: async () => ({ l0Title: '资料', l0Tags: [], l1Summary: '资料', l2Keypoints: [], shouldExtract: false }),
    extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
    graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
    topicProjector: vi.fn(async () => ({ topics: [] })),
  } as unknown as DshModelBridge
}

function makeSession(id: string, cwd = 'C:\\work\\dir-md'): Session {
  return {
    id,
    header: { id, version: 0, createdAt: 0, cwd },
    snapshotEvents: () => [],
    eventAt: () => undefined,
    deriveMessages: () => [{ id: `${id}-u`, role: 'user', content: [{ type: 'text', text: '测试' }], source: { kind: 'user' } }],
  } as unknown as Session
}

async function adminCall(runtime: StrataGateRuntime, method: string, url: string, body?: unknown, headers?: Record<string, string>) {
  let raw = ''
  const outHeaders: Record<string, string> = {}
  const res: WebResponse = {
    statusCode: 0,
    setHeader: (name, value) => { outHeaders[name.toLowerCase()] = value },
    end: (text) => { raw = text },
  }
  await handleAdminRequest(runtime, { method, url, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) }, res)
  return { status: res.statusCode, body: raw ? JSON.parse(raw) : null, headers: outHeaders }
}

describe('topic-directory-md core primitives', () => {
  it('tracks file and backup signatures, invalidates cached content, and skips identical backups', async () => {
    const dir = await makeTempDir()
    const store = new TopicDirectoryMdStore(join(dir, 'memory.db'))
    const ns = 'ns:cache'
    const missing = await store.readVersionSignature(ns)
    await store.write(ns, { kind: 'write', content: 'first' })
    const firstSignature = await store.readVersionSignature(ns)
    expect(firstSignature).not.toBe(missing)
    const first = await store.read(ns)
    expect(await store.read(ns)).toEqual(first)
    await store.write(ns, { kind: 'write', content: 'second' })
    expect((await store.read(ns)).content).toBe('second\n')
    expect(await store.readVersionSignature(ns)).not.toBe(firstSignature)
    const backupDir = join(store.directory(ns), '.backups')
    await mkdir(backupDir, { recursive: true })
    await writeFile(join(backupDir, 'zz-identical.json'), JSON.stringify({ id: 'zz-identical', createdAt: '2026-12-24', content: 'second\n' }))
    const withBackup = await store.readVersionSignature(ns)
    await writeFile(join(backupDir, 'zz-invalid.json'), 'not json')
    expect(await store.readVersionSignature(ns)).not.toBe(withBackup)
    await store.revertBackup(ns)
    expect((await store.read(ns)).content).toBe('first\n')
    await store.revertBackup(ns, 'zz-identical')
    expect((await store.read(ns)).content).toBe('second\n')
    await writeFile(store.filePath(ns)!, 'externally modified\n')
    expect((await store.read(ns)).content).toBe('externally modified\n')
    await rm(store.filePath(ns)!)
    expect((await store.read(ns)).exists).toBe(false)
  })

  it('resolves a hundred references against ten thousand indexed events', () => {
    const events = Array.from({ length: 10_000 }, (_, i) => makeEvent(`evt_${i.toString(16).padStart(8, '0')}_suffix`))
    const index = createEventRefIndex(events)
    const start = performance.now()
    for (let i = 0; i < 100; i++) {
      const event = events[i * 100]!
      expect(resolveEventByIdOrShortPrefix(index, event.id.slice(0, 12)).event?.id).toBe(event.id)
    }
    const elapsed = performance.now() - start
    console.log(`10,000 events / 100 indexed lookups: ${elapsed.toFixed(2)} ms`)
    expect(elapsed).toBeLessThan(150)
    expect(resolveEventByIdOrShortPrefix(events, events[9999]!.id).event?.id).toBe(events[9999]!.id)
    const ambiguous = [makeEvent('evt_abcdef01_one'), makeEvent('evt_abcdef01_two')]
    expect(resolveEventByIdOrShortPrefix(createEventRefIndex(ambiguous), 'evt_abcdef01').status).toBe('ambiguous')
    expect(resolveEventByIdOrShortPrefix(ambiguous, 'evt_abcdef01').status).toBe('ambiguous')
  })
  it('exports legacy topics deterministically once with capped representative short refs', async () => {
    const dir = await makeTempDir()
    const db = join(dir, 'memory.db')
    const store = new TopicDirectoryMdStore(db)
    const events = Array.from({ length: 10 }, (_, idx) =>
      makeEvent(`evt_a1b2c3d4_${String(idx).padStart(4, '0')}`, { title: `事项 ${idx}` }),
    )
    const legacy: MemoryTopic[] = [{
      id: 'topic_1',
      title: 'StrataGate 架构',
      description: '核心记忆架构演进',
      sourceEventIds: events.map((e) => e.id),
      sections: [{ title: '主题目录改造', sourceEventIds: events.map((e) => e.id) }],
      overview: [{
        kind: 'decision',
        title: '主题目录改造',
        text: '改用单一 directory.md，彻底停用旧版 topicProjector。',
        sourceEventIds: events.map((e) => e.id),
      }],
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:00:00.000Z',
      coverage: { totalEvents: 10, summarizedEvents: 10, omittedEvents: 0 },
    }]

    // Readonly preview must not create any file on disk
    const preview = await store.readOrPreview('ns:test', legacy, events)
    expect(preview.exists).toBe(false)
    expect(preview.migratedFromLegacy).toBe(true)
    expect(preview.content).toContain('# StrataGate 架构')
    expect(preview.content).toContain('## 主题目录改造')
    // Representative refs capped at 3 per paragraph
    const refs = [...preview.content.matchAll(/\[evt_[^\]]+\]/g)]
    expect(refs.length).toBe(3)
    const complete = exportLegacyTopicsToDirectoryMd(legacy, events, true)
    for (const event of events) expect(complete).toContain(`[${event.id}]`)

    // ensureMigrated writes once and marks .migrated
    const migrated = await store.ensureMigrated('ns:test', legacy, events)
    expect(migrated.exists).toBe(true)
    expect(migrated.filePath).toBeTruthy()
    const onDisk = await readFile(migrated.filePath!, 'utf8')
    expect(onDisk).toContain('# StrataGate 架构')

    // Clearing the file later must NOT re-trigger legacy overwrite
    await store.write('ns:test', { kind: 'write', content: '# 精简地图\n\n## 当前焦点\n- 只保留当前要点。\n' })
    const afterEdit = await store.ensureMigrated('ns:test', legacy, events)
    expect(afterEdit.content).toContain('# 精简地图')
    expect(afterEdit.content).not.toContain('StrataGate 架构')
  })

  it('hides paragraphs citing forgotten or hidden events immediately and flags needsReview', () => {
    const visible = [
      makeEvent('evt_1111aaaa0001', { title: '保留决定', summary: '继续使用 SQLite' }),
    ]
    const md = [
      '# 项目架构',
      '## 存储决策',
      '- 使用 SQLite 存储长期记忆 [evt_1111aaaa]。',
      '- 已遗忘的私密决定 [evt_9999dead]。',
      '',
      '无引用的普通说明段落仍保持可见。',
    ].join('\n')

    const filtered = filterDirectoryMdForVisibleEvents(md, visible)
    expect(filtered.markdown).toContain('使用 SQLite 存储长期记忆 [evt_1111aaaa]')
    expect(filtered.markdown).not.toContain('已遗忘的私密决定')
    expect(filtered.markdown).toContain('无引用的普通说明段落仍保持可见')
    expect(filtered.needsReview).toBe(true)
    expect(filtered.hiddenBlockCount).toBe(1)
    expect(filtered.staleRefs).toEqual(['evt_9999dead'])

    const parsed = parseTopicDirectoryMd(filtered.markdown, visible)
    expect(parsed.chapters).toHaveLength(1)
    expect(parsed.chapters[0]!.sections).toHaveLength(1)
    expect(parsed.chapters[0]!.sections[0]!.citations).toHaveLength(1)
    expect(parsed.chapters[0]!.sections[0]!.citations[0]!.eventId).toBe('evt_1111aaaa0001')
    expect(parsed.chapters[0]!.sections[0]!.blocks[0]!.displayText).toContain('[[cite:1:evt_1111aaaa0001]]')
  })

  it('computes pure DB warehouse events newest-first and avoids flooding legacy upgraded users', () => {
    const eOld = makeEvent('evt_old00001', { createdAt: '2026-12-01T00:00:00.000Z' })
    const eMid = makeEvent('evt_mid00002', { createdAt: '2026-12-10T00:00:00.000Z' })
    const eNew = makeEvent('evt_new00003', { createdAt: '2026-12-22T00:00:00.000Z' })

    // Legacy state with projectedVersions but no dreamingWatermark yet
    const legacyState: MemoryTopicState = {
      topics: [],
      jobs: [],
      projectedVersions: { [eOld.id]: memoryTopicEventFingerprint(eOld) },
    }
    const legacyWarehouse = computeWarehouseEvents([eOld, eMid, eNew], legacyState)
    expect(legacyWarehouse.map((e) => e.id)).toEqual([eNew.id, eMid.id])

    // Once dreamingWatermark is present, only events not matching watermark enter warehouse
    const wmState: MemoryTopicState = {
      topics: [],
      jobs: [],
      projectedVersions: {},
      dreamingWatermark: {
        [`event:${eOld.id}`]: memoryTopicEventFingerprint(eOld),
        [`event:${eMid.id}`]: memoryTopicEventFingerprint(eMid),
      },
    }
    const wmWarehouse = computeWarehouseEvents([eOld, eMid, eNew], wmState)
    expect(wmWarehouse.map((e) => e.id)).toEqual([eNew.id])
  })

  it('uses per-event legacy baselines across partial watermarks and detects real changes', () => {
    const old = makeEvent('evt_old00001')
    const fresh = makeEvent('evt_new00002')
    const projectedVersions = { [old.id]: legacyMemoryTopicEventFingerprint(old) }
    const state: MemoryTopicState = { topics: [], jobs: [], projectedVersions, dreamingWatermark: { 'block:one': 'v', 'message:one': 'v' } }
    expect(computeWarehouseEvents([old, fresh], state).map(event => event.id)).toEqual([fresh.id])
    expect(discoverDreaming([], [], [old, fresh], state.dreamingWatermark, {}, [], projectedVersions).units[0]!.eventIds).toEqual([fresh.id])
    state.dreamingWatermark![`event:${fresh.id}`] = memoryTopicEventFingerprint(fresh)
    expect(computeWarehouseEvents([old, fresh], state)).toEqual([])
    expect(discoverDreaming([], [], [old, fresh], state.dreamingWatermark, {}, [], projectedVersions).units).toEqual([])
    const changed = { ...old, summary: '真正变化' }
    expect(computeWarehouseEvents([changed, fresh], state).map(event => event.id)).toEqual([old.id])
    expect(discoverDreaming([], [], [changed, fresh], state.dreamingWatermark, {}, [], projectedVersions).units[0]!.eventIds).toEqual([old.id])
    const directory = new MemoryTopicDirectory()
    directory.restore(state)
    expect(directory.seedDreamingWatermarkFromProjectedVersions()).toBe(1)
    expect(directory.seedDreamingWatermarkFromProjectedVersions()).toBe(0)
    expect(directory.peekState().dreamingWatermark).toMatchObject({ 'block:one': 'v', [`event:${old.id}`]: projectedVersions[old.id], [`event:${fresh.id}`]: memoryTopicEventFingerprint(fresh) })
  })

  it('never includes directory text in any structured conflict and permits documentation words', async () => {
    const store = new TopicDirectoryMdStore(join(await makeTempDir(), 'memory.db'))
    const content = '# 目录\n\n- 可见内容 [evt_visible001]\n- 隐藏秘密 [evt_hidden0001]\n\n重复\n\n重复\n\nToken 预算 2000；token 消耗；Token budget；Basic 认证\n'
    const saved = await store.write('ns:a', { kind: 'write', content })
    for (const args of [
      { kind: 'write' as const, content: 'x', expectedVersion: 'stale' },
      { kind: 'edit' as const, content: 'x', old_text: 'missing' },
      { kind: 'edit' as const, content: 'x', old_text: '重复' },
    ]) {
      const error = await store.write('ns:a', args).catch(error => error)
      expect(error).toBeInstanceOf(TopicDirectoryMdConflictError)
      expect(error.currentVersion).toBe(saved.version)
      expect(error.message).not.toContain('隐藏秘密')
      expect(error.message).not.toContain('可见内容')
    }
    expect(filterDirectoryMdForVisibleEvents((await store.read('ns:a')).content, [makeEvent('evt_visible001')]).markdown).not.toContain('隐藏秘密')
  })

  it('enforces optimistic locking, credential guard, soft 2,000-token gauge, and backup revert', async () => {
    const dir = await makeTempDir()
    const store = new TopicDirectoryMdStore(join(dir, 'memory.db'))

    const w1 = await store.write('ns:a', { kind: 'write', content: '# 主题一\n\n## 小节\n初始内容。\n' })
    expect(w1.saved).toBe(true)
    expect(w1.overBudget).toBe(false)

    // Optimistic version conflict rejects stale writes and returns latest content
    await expect(store.write('ns:a', {
      kind: 'edit',
      old_text: '初始内容。',
      content: '更新内容。',
      expectedVersion: 'stale-hash',
    })).rejects.toThrow(/已被外部更新/)

    // Credential check rejects secrets
    await expect(store.write('ns:a', {
      kind: 'write',
      content: '# 密钥\napi_key = sk-supersecret12345678\n',
    })).rejects.toThrow(/凭据|密钥/)

    // Soft token gauge: over 2,000 tokens still saves with a gentle note (never rejects)
    const bigBody = `# 超长主题\n\n## 详情\n${'这是一段很长的中文记忆总结。'.repeat(220)}\n`
    const w2 = await store.write('ns:a', { kind: 'write', content: bigBody, expectedVersion: w1.version })
    expect(w2.saved).toBe(true)
    expect(w2.overBudget).toBe(true)
    expect(w2.estimatedTokens).toBeGreaterThan(TOPIC_DIRECTORY_MD_TOKEN_BUDGET)
    expect(w2.note).toContain('略超建议体积')
    expect(w2.snapshotId).toBeTruthy()

    // One-click backup revert restores previous content
    const reverted = await store.revertBackup('ns:a', w2.snapshotId!)
    expect(reverted.saved).toBe(true)
    const afterRevert = await store.read('ns:a')
    expect(afterRevert.content).toContain('初始内容。')
  })

  it('resolves short event prefixes unambiguously and formats collision-free short refs', () => {
    const events = [
      makeEvent('evt_abcd1234_aaaa'),
      makeEvent('evt_abcd1234_bbbb'),
      makeEvent('evt_98765432_cccc'),
    ]
    expect(resolveEventByIdOrShortPrefix(events, 'evt_98765432')).toMatchObject({ status: 'matched', event: events[2] })
    expect(resolveEventByIdOrShortPrefix(events, 'evt_abcd1234')).toMatchObject({ status: 'ambiguous' })
    expect(resolveEventByIdOrShortPrefix(events, 'evt_abcd1234_aaaa')).toMatchObject({ status: 'matched', event: events[0] })

    const allIds = events.map((e) => e.id)
    expect(formatShortEventRef(events[2]!.id, allIds)).toBe('evt_98765432')
    expect(formatShortEventRef(events[0]!.id, allIds)).toBe('evt_abcd1234_aaa')
  })

  it('renders 2,000-token directory.md context with warehouse footer and gentle cap', () => {
    expect(MEMORY_DIRECTORY_TOKEN_BUDGET).toBe(2_000)
    const warehouse = [
      makeEvent('evt_new1', { title: '刚发生的部署调整' }),
      makeEvent('evt_new2', { title: '新增性能优化记录' }),
    ]
    const md = '# StrataGate\n\n## 目录改造\n采用单一 directory.md [evt_abc12345]。\n'
    const rendered = renderDirectoryMdContext(md, warehouse)
    expect(rendered).toContain('[StrataGate 长期记忆地图]')
    expect(rendered).toContain('# StrataGate')
    expect(rendered).toContain('新增 2 条事件')
    expect(rendered).toContain('刚发生的部署调整')
    expect(estimateTokens(rendered)).toBeLessThanOrEqual(MEMORY_DIRECTORY_TOKEN_BUDGET)

    // Oversized markdown gets gracefully truncated within budget
    const huge = `# 巨型目录\n${Array.from({ length: 300 }, (_, i) => `- 第 ${i} 条非常详细的历史过程说明内容记录。`).join('\n')}`
    const capped = renderDirectoryMdContext(huge, warehouse)
    expect(estimateTokens(capped)).toBeLessThanOrEqual(MEMORY_DIRECTORY_TOKEN_BUDGET)
    expect(capped).toContain('超出 2000 tokens 软预算')
  })
})

describe('runtime, Dreaming tools, schedule, diagnostics, and admin HTTP integration', () => {
  async function legacyFixture() {
    const dir = await makeTempDir('sg-retire-')
    const database = join(dir, 'memory.db')
    let eventId = ''
    for (const namespace of ['a', 'b']) {
      const memory = await StrataGate.open({ database, namespace })
      try {
        const result = await memory.recordAgentEvent({ content: `旧记录 ${namespace}`, title: `事件 ${namespace}` })
        if (namespace === 'b') eventId = result.eventId!
      } finally { await memory.close() }
    }
    const db = new DatabaseSync(database)
    try {
      db.exec(`DROP TABLE dreaming_state;
        CREATE TABLE memory_topic_state(namespace TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE memory_topics(namespace TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE memory_topic_jobs(namespace TEXT NOT NULL, id TEXT, position INTEGER, payload_json TEXT, lease_until TEXT);
        CREATE TABLE memory_topic_versions(namespace TEXT NOT NULL, kind TEXT, entry_key TEXT, version TEXT);
        PRAGMA user_version = 15; UPDATE memory_spaces SET schema_version = 15;`)
      for (const namespace of ['a', 'b']) {
        const topic = { id: `topic-${namespace}`, title: `旧主题 ${namespace}`, description: '历史目录', sourceEventIds: [eventId], overview: [], createdAt: '2026-01-01', updatedAt: '2026-01-01', sourceVersions: {}, projectorVersion: 1, invalidated: false }
        db.prepare('INSERT INTO memory_topics VALUES (?, ?, ?, ?, ?)').run(namespace, topic.id, 0, JSON.stringify(topic), '2026-01-01')
        db.prepare('INSERT INTO memory_topic_state VALUES (?, ?, ?)').run(namespace, JSON.stringify({ storageFormat: 2, lastAutoDreamingAt: '2026-01-01' }), '2026-01-01')
      }
    } finally { db.close() }
    const runtime = new StrataGateRuntime({ ...makeConfig(database), agentMemoryRetrievalWeight: 0 }, makeModels(), () => {}, async () => {}, () => undefined)
    return { database, eventId, runtime }
  }

  function legacyTables(database: string): string[] {
    const db = new DatabaseSync(database, { readOnly: true })
    try { return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memory_topic%'").all() as Array<{ name: string }>).map(row => row.name) }
    finally { db.close() }
  }

  it('exports every namespace including hidden agent events before dropping the legacy tables', async () => {
    const { database, eventId, runtime } = await legacyFixture()
    try {
      const path = runtime.topicDirectoryMd.filePath('a')!
      await mkdir(runtime.topicDirectoryMd.directory('a'), { recursive: true })
      await writeFile(path, '用户编辑\r\n')
      await Promise.all([runtime.retireLegacyTopicsIfNeeded(), runtime.retireLegacyTopicsIfNeeded()])
      expect(await readFile(path, 'utf8')).toBe('用户编辑\r\n')
      const content = await readFile(runtime.topicDirectoryMd.filePath('b')!, 'utf8')
      expect(content).toContain('旧主题 b')
      expect(content).toContain(eventId.slice(0, 12))
      expect(legacyTables(database)).toEqual([])
      const db = new DatabaseSync(database, { readOnly: true })
      try { expect(db.prepare('SELECT count(*) AS count FROM dreaming_state').get()).toMatchObject({ count: 2 }) } finally { db.close() }
      await runtime.retireLegacyTopicsIfNeeded()
    } finally { await runtime.close() }
    const again = new StrataGateRuntime(makeConfig(database), makeModels(), () => {}, async () => {}, () => undefined)
    try { await again.retireLegacyTopicsIfNeeded(); expect(legacyTables(database)).toEqual([]) } finally { await again.close() }
  })

  it('skips orphan legacy namespaces and still exports live namespaces', async () => {
    const { database, runtime } = await legacyFixture()
    const db = new DatabaseSync(database)
    try {
      db.prepare('INSERT INTO memory_topics VALUES (?, ?, ?, ?, ?)').run('orphan', 'old', 0, JSON.stringify({ id: 'old', title: 'orphan' }), 'time')
    } finally { db.close() }
    try {
      await runtime.retireLegacyTopicsIfNeeded()
      expect(legacyTables(database)).toEqual([])
      expect((await runtime.topicDirectoryMd.read('b')).content).toContain('旧主题 b')
    } finally { await runtime.close() }
  })

  it('keeps old tables when export fails and retries after the failure is repaired', async () => {
    const { database, runtime } = await legacyFixture()
    try {
      const original = runtime.topicDirectoryMd.ensureMigrated.bind(runtime.topicDirectoryMd)
      const failure = vi.spyOn(runtime.topicDirectoryMd, 'ensureMigrated').mockRejectedValueOnce(new Error('disk failure'))
      await runtime.retireLegacyTopicsIfNeeded()
      expect(legacyTables(database)).toEqual(expect.arrayContaining(['memory_topics', 'memory_topic_state']))
      failure.mockImplementation(original)
      await runtime.retireLegacyTopicsIfNeeded()
      expect((await runtime.topicDirectoryMd.read('b')).content).toContain('旧主题 b')
      expect(legacyTables(database)).toEqual([])
    } finally { await runtime.close() }
  })

  it('rejects both retired retry routes and the runtime retry', async () => {
    const { runtime } = await legacyFixture()
    try {
      await expect(runtime.adminRetryJob('b', 'topic-projection', 'old')).rejects.toThrow('已退役')
      for (const path of ['/api/stratagate/topics/retry?namespace=b&jobId=old', '/api/stratagate/jobs/retry?namespace=b&kind=topic-projection&jobId=old']) {
        const response = await adminCall(runtime, 'POST', path)
        expect(response.status).toBe(410)
        expect(JSON.stringify(response.body)).toContain('已退役')
      }
    } finally { await runtime.close() }
  })

  it('requires a workspace when a Markdown chapter ID exists in multiple workspaces', async () => {
    const dir = await makeTempDir('sg-dir-md-ambiguous-')
    const database = join(dir, 'memory.db')
    const first = makeSession('one', join(dir, 'one'))
    const second = makeSession('two', join(dir, 'two'))
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels(), () => {}, async () => {}, () => undefined)
    try {
      for (const session of [first, second]) {
        const namespace = runtime.namespaceFor(session)
        const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
        try {
          await memory.appendTurn({ user: '工作记录', assistant: '已记录', threadId: 'thread' }, { deferDerivation: true })
          const block = memory.listBlocks()[0]!
          await memory.addEvent({ id: 'evt_shared0001', title: '共同记录', summary: '共同内容', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
        } finally { await memory.close() }
        await runtime.topicDirectoryMd.write(namespace, { kind: 'write', content: '# 共同主题\n\n- 共同内容 [evt_shared0001]\n' })
      }
      const listed = await runtime.listTopics(first) as { topics: Array<{ id: string }> }
      const id = listed.topics[0]!.id
      await expect(runtime.searchEvents(first, '', { topicId: id, scope: 'all' })).rejects.toThrow(/Ambiguous memory topic/)
      await expect(runtime.expandTopic(first, id)).rejects.toThrow(/Ambiguous memory topic/)
      expect(await runtime.searchEvents(first, '', { topicId: id, workspace: runtime.namespaceFor(first) })).toMatchObject({ anchorOnly: true })
    } finally { await runtime.close() }
  })

  it('supports short-prefix expandEvent, Dreaming directory.md edit + incremental watermark, schedule, and HTTP APIs', async () => {
    const dir = await makeTempDir('sg-dir-md-rt-')
    const database = join(dir, 'memory.db')
    const session = makeSession('md-session', dir)
    const openPath = vi.fn(async () => {})
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels(), () => {}, async () => {}, () => undefined, openPath)
    const namespace = runtime.namespaceFor(session)

    try {
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
      const evtA = 'evt_a1b2c3d4_1111_2222_3333'
      const evtB = 'evt_a1b2c3d4_9999_8888_7777'
      const evtC = 'evt_f0e1d2c3_5555_6666_7777'
      try {
        await seed.appendTurn({ user: '决定采用单一 directory.md', assistant: '已记录', threadId: 't1' }, { deferDerivation: true })
        const block = seed.listBlocks()[0]!
        await seed.addEvent({ id: evtA, title: '采用 directory.md 方案', summary: '正式切换为单文件 Markdown 记忆地图。', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
        await seed.addEvent({ id: evtB, title: '保留未整理仓库', summary: '仓库纯由 SQLite 水位线计算。', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
        await seed.addEvent({ id: evtC, title: '主会话预算提升到 2000 tokens', summary: '主会话全文注入目录地图。', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      } finally {
        await seed.close()
      }

      // 1) Main session expandEvent supports unambiguous 8-char short prefix and rejects ambiguous prefix
      const expanded = await runtime.expandEvent(session, 'evt_f0e1d2c3') as { results: { id: string; title: string; cite: string } }
      expect(expanded.results.id).toBe(evtC)
      expect(expanded.results.title).toBe('主会话预算提升到 2000 tokens')
      expect(expanded.results.cite).toMatch(/^\[M\d+\]$/)
      await expect(runtime.expandEvent(session, 'evt_a1b2c3d4')).rejects.toThrow(/Ambiguous event id prefix/)

      // 2) Dreaming start -> Orient payload exposes directoryMd & warehouse (3 items)
      runtime.setDreamingHost({
        open: async () => 'stratagate-dreaming:test',
        run: async () => {},
        close: async () => {},
      }, 'memory')
      const started = await runtime.adminDreamingControl(namespace, 'start') as { run: { id: string; epoch: number }; schedule: { warehouseCount: number; cooldownMs: number; idleThresholdMs: number } }
      expect(started.schedule.warehouseCount).toBe(3)
      expect(started.schedule.cooldownMs).toBe(DREAMING_AUTO_INTERVAL)
      expect(started.schedule.idleThresholdMs).toBe(DREAMING_IDLE_TIME)

      const ctx = await runtime.dreamingContext(namespace, started.run.id) as { payload: { directoryMd: { exists: boolean }; warehouse: { total: number } } }
      expect(ctx.payload.directoryMd.exists).toBe(false)
      expect(ctx.payload.warehouse.total).toBe(3)
      expect((ctx.payload as any).existingExperiences).toEqual([])
      expect((ctx.payload as any).warehouse.preview.every((event: any) => typeof event.summaryPreview === 'string')).toBe(true)
      expect(ctx.payload).not.toHaveProperty('failedJobs')

      // 3) dreaming_search(kind: "warehouse") paginates unsorted warehouse events
      const whRes = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_search',
        args: { kind: 'warehouse', offset: 0, limit: 2 },
      }, started.run.epoch) as { items: Array<{ id: string }>; total: number; nextOffset: number | null }
      expect(whRes.total).toBe(3)
      expect(whRes.items).toHaveLength(2)
      expect(whRes.nextOffset).toBe(2)

      // 4) dreaming_read(kind: "directory") works without `id`
      const readDir = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_read',
        args: { kind: 'directory' },
      }, started.run.epoch) as { exists: boolean; content: string; version: string | null; warehouseTotal: number }
      expect(readDir.exists).toBe(false)
      expect(readDir.warehouseTotal).toBe(3)

      // 5) dreaming_write(target: "directory", kind: "write") + incremental processedEventIds advances watermark!
      const written = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_write',
        args: {
          target: 'directory',
          kind: 'write',
          content: '# StrataGate 记忆系统\n\n## 目录地图改造\n- 切换为单一 directory.md [evt_f0e1d2c3]。\n- 保留纯 DB 未整理仓库 [evt_a1b2c3d4_9999]。\n',
          processedEventIds: [evtC, evtB],
        },
      }, started.run.epoch) as { saved: boolean; version: string; watermarkAdvanced: number }
      expect(written.saved).toBe(true)
      expect(written.watermarkAdvanced).toBe(2)

      // Warehouse now shrinks from 3 -> 1 immediately (only evtA left)!
      const whAfter = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_search',
        args: { kind: 'warehouse' },
      }, started.run.epoch) as { total: number; items: Array<{ id: string }> }
      expect(whAfter.total).toBe(1)
      expect(whAfter.items[0]!.id).toBe(evtA)

      // 6) dreaming_write(target: "directory", kind: "edit") updates section & creates backup
      const edited = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_write',
        args: {
          target: 'directory',
          kind: 'edit',
          version: written.version,
          old_text: '- 切换为单一 directory.md [evt_f0e1d2c3]。',
          content: '- 正式上线单一 directory.md（2,000 token 预算）[evt_f0e1d2c3]。',
        },
      }, started.run.epoch) as { saved: boolean; snapshotId: string | null }
      expect(edited).toMatchObject({ saved: true })
      expect(edited.snapshotId).toBeTruthy()
      const updatedContext = await runtime.dreamingContext(namespace, started.run.id) as any
      expect(updatedContext.payload.directoryMd).toMatchObject({ exists: true, version: expect.any(String), content: expect.stringContaining('正式上线') })
      expect(updatedContext.payload).not.toHaveProperty('directoryOverview')

      // 7) HTTP API: /topics, /topic-events, /topics/open-file, /topics/revert-md, and /dashboard ETag invalidation
      const topicsRes = await adminCall(runtime, 'GET', `/api/stratagate/topics?namespace=${encodeURIComponent(namespace)}`)
      expect(topicsRes.status).toBe(200)
      expect(topicsRes.body.bootstrap).toBeNull()
      expect(topicsRes.body.warehouse.total).toBe(1)
      expect(topicsRes.body.directoryMd.chapters).toHaveLength(1)
      expect(topicsRes.body.directoryMd.chapters[0].sections[0].citations).toHaveLength(2)
      expect(topicsRes.body.directoryMd.charCount).toBeGreaterThan(0)
      expect(topicsRes.body.directoryMd).not.toHaveProperty('raw')
      for (const block of topicsRes.body.directoryMd.chapters[0].sections[0].blocks) {
        expect(block).not.toHaveProperty('rawText')
        expect(block).not.toHaveProperty('citations')
        expect(block).toHaveProperty('displayText')
      }
      expect(topicsRes.body.directoryMd.hasBackup).toBe(true)
      expect(JSON.stringify(topicsRes.body)).not.toContain('"sourceEventIds"')

      const chapterId = topicsRes.body.directoryMd.chapters[0].id as string
      const listed = await runtime.listTopics(session) as { topics: Array<{ id: string }> }
      expect(listed.topics.map(topic => topic.id)).toContain(chapterId)
      const searched = await runtime.searchEvents(session, '', { topicId: chapterId }) as { anchorOnly: boolean }
      expect(searched.anchorOnly).toBe(true)
      expect(JSON.stringify(searched)).toContain(evtC)
      await expect(runtime.searchEvents(session, '', { topicId: 'md-ch:missing' })).rejects.toThrow(/Unknown/)
      const dreamSearch = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_search', args: { kind: 'events', topicId: chapterId, query: '' },
      }, started.run.epoch) as { anchorOnly: boolean; items: Array<{ id: string }> }
      expect(dreamSearch.anchorOnly).toBe(true)
      expect(dreamSearch.items.map(item => item.id)).toContain(evtC)
      const dreamTopic = await runtime.dreamingExecute(namespace, started.run.id, {
        tool: 'dreaming_read', args: { kind: 'topic', id: chapterId },
      }, started.run.epoch) as { id: string; anchorOnly: boolean }
      expect(dreamTopic).toMatchObject({ id: chapterId, anchorOnly: true })

      const path = runtime.topicDirectoryMd.filePath(namespace)!
      const original = await readFile(path, 'utf8')
      await writeFile(path, `${original}\n- 隐藏秘密 [evt_hidden0001]\n\n重复文本\n\n重复文本\n`)
      for (const args of [
        { target: 'directory', kind: 'write', content: 'x', version: 'stale', expected: 'VERSION_CONFLICT' },
        { target: 'directory', kind: 'edit', content: 'x', old_text: 'missing', expected: 'OLD_TEXT_NOT_FOUND' },
        { target: 'directory', kind: 'edit', content: 'x', old_text: '重复文本', expected: 'OLD_TEXT_AMBIGUOUS' },
      ]) {
        const { expected, ...writeArgs } = args
        const conflict = await runtime.dreamingExecute(namespace, started.run.id, { tool: 'dreaming_write', args: writeArgs }, started.run.epoch) as { error: string; conflictCode: string; currentDirectory: string }
        expect(conflict.conflictCode).toBe(expected)
        expect(conflict.currentDirectory).toContain('目录地图改造')
        expect(JSON.stringify(conflict)).not.toContain('隐藏秘密')
        const run = await (runtime as any).dreamingRun(namespace, started.run.id)
        expect(JSON.stringify(run.trace)).not.toContain('隐藏秘密')
        expect(JSON.stringify(run.lastWriteFailure)).not.toContain('隐藏秘密')
      }
      await writeFile(path, original)
      const mdEventsRes = await adminCall(runtime, 'GET', `/api/stratagate/topic-events?namespace=${encodeURIComponent(namespace)}&topicId=${encodeURIComponent(chapterId)}`)
      expect(mdEventsRes.status).toBe(200)
      expect(mdEventsRes.body.items.map((i: { id: string }) => i.id)).toEqual([evtC, evtB])

      const dash1 = await adminCall(runtime, 'GET', `/api/stratagate/dashboard?namespace=${encodeURIComponent(namespace)}`)
      expect(dash1.status).toBe(200)
      const etag1 = dash1.headers.etag!
      const dash304 = await adminCall(runtime, 'GET', `/api/stratagate/dashboard?namespace=${encodeURIComponent(namespace)}`, undefined, { 'if-none-match': etag1 })
      expect(dash304.status).toBe(304)

      // External human edit to directory.md immediately busts dashboard ETag
      const mdPath = runtime.topicDirectoryMd.filePath(namespace)!
      await writeFile(mdPath, '# 手动编辑后的地图\n\n## 测试\n人工改写内容。\n', 'utf8')
      const dash2 = await adminCall(runtime, 'GET', `/api/stratagate/dashboard?namespace=${encodeURIComponent(namespace)}`, undefined, { 'if-none-match': etag1 })
      expect(dash2.status).toBe(200)
      expect(dash2.headers.etag).not.toBe(etag1)
      expect(dash2.body.data.topicDirectory.directoryMd.chapters[0].title).toBe('手动编辑后的地图')

      // open-file endpoint invokes host openPath on directory.md
      const opened = await adminCall(runtime, 'POST', `/api/stratagate/topics/open-file?namespace=${encodeURIComponent(namespace)}`)
      expect(opened.status).toBe(200)
      expect(opened.body.opened).toBe(true)
      expect(openPath).toHaveBeenCalledTimes(1)

      // revert-md endpoint restores backup snapshot cleanly
      const reverted = await adminCall(runtime, 'POST', `/api/stratagate/topics/revert-md?namespace=${encodeURIComponent(namespace)}`, { snapshotId: edited.snapshotId })
      expect(reverted.status).toBe(200)
      expect(reverted.body.reverted.saved).toBe(true)
      expect(reverted.body.topicDirectory.context).toContain('切换为单一 directory.md')
      const batch = await runtime.dreamingExecute(namespace, started.run.id, { tool: 'dreaming_write', args: { target: 'batch', actions: [
        { target: 'directory', kind: 'write', content: '# 批量保存的地图\n\n保留成功写入。\n' },
        { target: 'invalid', kind: 'write' },
      ] } }, started.run.epoch) as any
      expect(batch).toMatchObject({ total: 2, succeeded: 1, failed: 1 })
      expect((await runtime.topicDirectoryMd.read(namespace)).content).toContain('保留成功写入')
      const originalExecute = runtime.dreamingExecute.bind(runtime)
      const executeSpy = vi.spyOn(runtime, 'dreamingExecute').mockImplementation(async (...args) => {
        const result = await originalExecute(...args)
        if (args[2].args.target === 'directory') {
          const current = await (runtime as any).dreamingRun(namespace, started.run.id)
          await (runtime as any).dreamingMutate(namespace, current, { kind: 'suspend', reason: '用户暂停', pauseReason: 'user' })
        }
        return result
      })
      const stopped = await originalExecute(namespace, started.run.id, { tool: 'dreaming_write', args: { target: 'batch', actions: [
        { target: 'directory', kind: 'write', content: '# 暂停前已保存\n' },
        { target: 'directory', kind: 'write', content: '# 暂停后不应保存\n' },
      ] } }, started.run.epoch) as any
      executeSpy.mockRestore()
      expect(stopped).toMatchObject({ succeeded: 1, stoppedEarly: true })
      expect((await runtime.topicDirectoryMd.read(namespace)).content).toContain('暂停前已保存')
      const resumed = await runtime.adminDreamingControl(namespace, 'resume', started.run.id) as { run: { epoch: number } }
      await runtime.dreamingExecute(namespace, started.run.id, { tool: 'dreaming_finish', args: { summary: '整理了长期记忆地图。' } }, resumed.run.epoch)
      const finished = await runtime.adminDreamingStatus(namespace) as any
      const letter = await runtime.adminDailyLetterView(namespace, finished.letterDates[0])
      expect(letter).toMatchObject({ source: 'briefing', paragraphs: ['整理了长期记忆地图。'], reports: [{ id: started.run.id, changes: { items: expect.arrayContaining([expect.objectContaining({ kind: 'directory-md' })]) } }] })
    } finally {
      await runtime.close()
    }
  })

  it('tracks per-tool call and failure breakdown in DiagnosticsRecorder.snapshot().toolUsage', async () => {
    const dir = await makeTempDir('sg-diag-tools-')
    const diag = new DiagnosticsRecorder(join(dir, 'memory.db'))
    try {
      diag.record({ namespace: 'ns:diag', stage: 'tools' }, { toolCalls: 1, toolFailures: 0, 'toolCall:memory_topics': 1 })
      diag.record({ namespace: 'ns:diag', stage: 'tools' }, { toolCalls: 1, toolFailures: 0, 'toolCall:memory_search': 1 })
      diag.record({ namespace: 'ns:diag', stage: 'tools' }, { toolCalls: 1, toolFailures: 1, 'toolCall:memory_read': 1, 'toolFailure:memory_read': 1 }, { error: 'Unknown event' })
      const snap = diag.snapshot('ns:diag')
      expect(snap.toolUsage).toEqual({
        memory_topics: { calls: 1, failures: 0 },
        memory_search: { calls: 1, failures: 0 },
        memory_read: { calls: 1, failures: 1 },
      })
    } finally {
      diag.close()
    }
  })
})
