import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { StrataGate, type TopicProjectionContext } from '@diqier/stratagate'
import { SqliteStorage } from '@diqier/stratagate/sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { handleAdminRequest } from '../src/web.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const dummyModels = {
  isReady: () => true,
  onAdaptersUpdated: () => () => {},
  run: async <T>(_session: Session, op: () => Promise<T>) => op(),
  runDetached: async <T>(_id: string, op: () => Promise<T>) => op(),
  summarizer: async () => ({ l0Title: 'ok', l0Tags: ['tag'], l1Summary: 'ok summary', l2Keypoints: ['pt'], shouldExtract: false }),
  extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
  graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
  topicProjector: async (ctx: TopicProjectionContext) => ({
    topics: [{
      title: '自动归档主题',
      description: '由后台投影生成',
      sourceEventIds: ctx.events.map((e) => e.id),
      sections: [{ title: '默认小节', sourceEventIds: ctx.events.map((e) => e.id) }],
      overview: [{ kind: 'history' as const, title: '默认小节', text: '测试记录。', sourceEventIds: ctx.events.map((e) => e.id) }],
    }],
  }),
}

function makeRuntime(database: string, overrides = {}, onError = vi.fn()) {
  const runtime = new StrataGateRuntime({
    database,
    namespaceMode: 'project',
    namespacePrefix: 'dsh',
    globalNamespace: 'global',
    blockTurnSize: 1,
    blockDecayLambda: 0.3,
    ingestSubagents: false,
    maxOutputTokens: 2048,
  }, { ...dummyModels, ...overrides } as unknown as DshModelBridge, onError)
  return { runtime, onError }
}

async function httpGet(runtime: StrataGateRuntime, path: string): Promise<{ status: number; body: any }> {
  let statusCode = 200
  let raw = ''
  await handleAdminRequest(runtime, {
    method: 'GET',
    url: `/api/stratagate/${path}`,
    headers: {},
  }, {
    get statusCode() { return statusCode },
    set statusCode(v) { statusCode = v },
    setHeader() {},
    end(chunk = '') { raw += chunk },
  })
  return { status: statusCode, body: raw ? JSON.parse(raw) : null }
}

function corruptNamespace(database: string, namespace: string): void {
  const db = new DatabaseSync(database)
  try {
    db.prepare(`UPDATE blocks SET l0_tags_json = '{not-valid-json' WHERE namespace = ?`).run(namespace)
  } finally {
    db.close()
  }
}

describe('P0/P1 fault isolation and decoupling', () => {
  it('#3 isolates a corrupted namespace across syncConfiguredSettings, dashboard/overview, directory prompt, and cross-workspace search', async () => {
    const dir = await tempDir('sg-p1-isolation-')
    const database = join(dir, 'memory.db')
    const healthyDir = join(dir, 'healthy-proj')
    const brokenDir = join(dir, 'broken-proj')
    const healthySession = { id: 'sess-healthy', header: { cwd: healthyDir }, snapshotEvents: () => [], deriveMessages: () => [] } as unknown as Session
    const brokenSession = { id: 'sess-broken', header: { cwd: brokenDir }, snapshotEvents: () => [], deriveMessages: () => [] } as unknown as Session

    const { runtime: seeder } = makeRuntime(database)
    const healthyNs = seeder.namespaceFor(healthySession)
    const brokenNs = seeder.namespaceFor(brokenSession)
    await seeder.close()

    const healthyMem = await StrataGate.open({ database, namespace: healthyNs, blockTurnSize: 1, summarizer: dummyModels.summarizer })
    await healthyMem.appendTurn({ user: '健康工作区里有蓝鲸部署架构记录', assistant: '已记住蓝鲸架构', threadId: 'sess-healthy' })
    await healthyMem.recordAgentEvent({ content: '健康工作区采用 SQLite WAL 持久化策略', category: 'fact' })
    await healthyMem.close()

    const brokenMem = await StrataGate.open({ database, namespace: brokenNs, blockTurnSize: 1, summarizer: dummyModels.summarizer })
    await brokenMem.appendTurn({ user: '损坏工作区原始记录', assistant: '收到', threadId: 'sess-broken' })
    await brokenMem.close()

    // Corrupt one workspace's JSON column in SQLite
    corruptNamespace(database, brokenNs)

    // Keep background model projection idle so directory assertions stay deterministic
    // even when Windows CI takes >250ms between runtime construction and buildMemoryDirectory.
    const { runtime, onError } = makeRuntime(database, { isReady: () => false })
    try {
      // 1) Startup settings sync must succeed for healthy workspaces without throwing
      await expect(runtime.syncConfiguredSettings()).resolves.toBeUndefined()

      // 2) Dashboard and Overview must return HTTP 200 with healthy workspace intact
      const dash = await httpGet(runtime, `dashboard?namespace=${encodeURIComponent(healthyNs)}`)
      expect(dash.status).toBe(200)
      expect(dash.body.overview.namespaces.map((n: any) => n.namespace)).toContain(healthyNs)
      expect(dash.body.data.blocks.length).toBeGreaterThan(0)

      const ov = await httpGet(runtime, 'overview')
      expect(ov.status).toBe(200)
      expect(ov.body.namespaces.map((n: any) => n.namespace)).toContain(healthyNs)

      // 3) buildMemoryDirectory must not wipe current healthy directory due to broken sibling
      const dirPrompt = await runtime.buildMemoryDirectory(healthySession)
      expect(dirPrompt).toContain('SQLite WAL')

      // 4) Cross-workspace tools (scope='all') must skip broken namespace and still return healthy hits
      const eventsRes = await runtime.searchEvents(healthySession, 'SQLite WAL', { scope: 'all' }) as any
      expect(eventsRes.groups.some((g: any) => g.namespace === healthyNs && g.items.length > 0)).toBe(true)

      const rawRes = await runtime.searchRaw(healthySession, '蓝鲸部署架构', 5, 'all') as any
      expect(rawRes.groups.some((g: any) => g.namespace === healthyNs && g.items.length > 0)).toBe(true)

      const topicsRes = await runtime.listTopics(healthySession, { scope: 'all' }) as any
      expect(topicsRes.groups.some((g: any) => g.namespace === healthyNs)).toBe(true)

      expect(onError).toHaveBeenCalled()
    } finally {
      await runtime.close()
    }
  })

  it('#4 continues plugin startup with a warning when an unrelated legacy v0 session file is truncated/corrupt', async () => {
    const dir = await tempDir('sg-p1-legacy-v0-')
    const sessionRoot = join(dir, 'sessions')
    const corruptDir = join(sessionRoot, 'proj-a', 'corrupt-v0')
    const validDir = join(sessionRoot, 'proj-a', 'valid-v0')
    await mkdir(corruptDir, { recursive: true })
    await mkdir(validDir, { recursive: true })
    // Truncated / broken JSONL file
    await writeFile(join(corruptDir, 'session.jsonl'), '{"type":"header","version":0\n{broken', 'utf8')
    const validCwd = process.platform === 'win32' ? 'C:\\redacted\\workspace' : '/redacted/workspace'
    const validSource = (await readFile(new URL('fixtures/legacy-session-v0/session.jsonl', import.meta.url), 'utf8'))
      .replace(/("cwd":)"[^"]*"/, `$1${JSON.stringify(validCwd)}`)
    await writeFile(join(validDir, 'session.jsonl'), validSource, 'utf8')

    const ctx = new Context()
    const warn = vi.spyOn(ctx.logger, 'warn')
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime, { mode: 'native' })
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'test', model: 'test' })
      // Must NOT throw on startup despite corrupt v0 file!
      await expect(ctx.plugin(plugin, { database: join(dir, 'memory.db'), sessionRoot })).resolves.toBeDefined()
      expect(ctx.tools.get('memory_search')).toBeDefined()
      expect(existsSync(join(validDir, 'session.v1.jsonl'))).toBe(true)
      expect(warn.mock.calls.some(([msg]) => String(msg).includes('skipped 1 legacy Session file'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('#5 sleeping per-thread derivation backoff timer does not starve other namespace derivation work while keeping legacy topicProjector retired', async () => {
    const dir = await tempDir('sg-p1-backoff-starve-')
    const database = join(dir, 'memory.db')
    const session = { id: 'thread-backoff', header: { cwd: dir }, snapshotEvents: () => [], deriveMessages: () => [] } as unknown as Session
    const { runtime } = makeRuntime(database)
    const namespace = runtime.namespaceFor(session)
    const worker = runtime as unknown as {
      runBackgroundWorker(): Promise<void>
      derivationTimers: Map<string, ReturnType<typeof setTimeout>>
      backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined
    }
    clearTimeout(worker.backgroundWorkerTimer)
    worker.backgroundWorkerTimer = undefined
    try {
      const mem = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: dummyModels.summarizer })
      await mem.appendTurn({ user: '独立线程对话用于验证退避定时器不会饿死同空间后台整理', assistant: '已记录', threadId: 'other-thread' }, { deferDerivation: true })
      await mem.recordAgentEvent({ content: '新事件进入未整理仓库等待 Dreaming', category: 'fact' })
      await mem.close()

      // Simulate Thread A sleeping in a 60s retry backoff timer
      const fakeTimer = setTimeout(() => {}, 60_000)
      worker.derivationTimers.set(`${namespace}\u0000thread-backoff`, fakeTimer)
      try {
        await worker.runBackgroundWorker()
      } finally {
        clearTimeout(fakeTimer)
        worker.derivationTimers.delete(`${namespace}\u0000thread-backoff`)
      }

      const verify = await StrataGate.open({ database, namespace })
      try {
        expect(verify.listBlocks().every((b) => b.processingStatus === 'ready')).toBe(true)
        // Legacy topicProjector stays retired and is never auto-invoked
        expect(verify.listMemoryTopics().some((t) => !t.isFallback)).toBe(false)
      } finally {
        await verify.close()
      }
    } finally {
      await runtime.close()
    }
  })

  it('#8 degrades gracefully when Persistent Profile fails in system-prompt/assemble and when surface-sync fails inside space(session)', async () => {
    const dir = await tempDir('sg-p1-request-path-')
    const database = join(dir, 'memory.db')

    // 8a: Persistent Profile failure must not crash chat prompt assembly
    const ctx = new Context()
    const on = vi.spyOn(ctx, 'on')
    vi.spyOn(StrataGateRuntime.prototype, 'getPersistentProfile').mockImplementation(() => {
      throw new Error('SQLITE_BUSY reading persistent profile')
    })
    vi.spyOn(StrataGateRuntime.prototype, 'buildAutoContext').mockResolvedValue('auto-ok')
    vi.spyOn(StrataGateRuntime.prototype, 'buildMemoryDirectory').mockResolvedValue('dir-ok')
    vi.spyOn(StrataGateRuntime.prototype, 'buildDailyContext').mockResolvedValue('daily-ok')
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime, { mode: 'native' })
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'test', model: 'test' })
      await ctx.plugin(plugin, { database })
      const handler = on.mock.calls.find(([event]) => event === 'system-prompt/assemble')?.[1] as any
      const session = { id: 'profile-err-session', header: { cwd: dir } }
      const result = await handler({}, { agent: { session } }, async () => ({ sections: [], contexts: [] }))
      expect(result.sections.map((s: any) => s.name)).toEqual(['stratagate:memory-directory', 'stratagate:daily-notes'])
      expect(result.contexts.map((c: any) => c.name)).toEqual(['stratagate:auto-memory'])
    } finally {
      await ctx.fiber.dispose()
      vi.restoreAllMocks()
    }

    // 8b: Session Memory surface-sync failure inside space(session) must not break Long-Term tools
    const { runtime, onError } = makeRuntime(database)
    const session = { id: 'surface-err-session', header: { cwd: dir }, snapshotEvents: () => [], deriveMessages: () => [] } as unknown as Session
    const namespace = runtime.namespaceFor(session)
    const seed = await StrataGate.open({ database, namespace })
    await seed.recordAgentEvent({ content: '长期事件应不受会话表面同步报错影响', category: 'fact' })
    await seed.close()
    vi.spyOn(runtime as any, 'syncPendingRetrySurface').mockRejectedValue(new Error('surface flush failed'))
    try {
      const search = await runtime.searchEvents(session, '不受会话表面同步报错影响', { scope: 'current' }) as any
      expect(search.groups[0].items.length).toBeGreaterThan(0)
      expect(onError).toHaveBeenCalled()
    } finally {
      await runtime.close()
    }
  })
})
