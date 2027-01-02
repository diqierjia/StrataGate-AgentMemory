import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrataGate, DERIVATION_LEASE_MS, DERIVATION_MAX_ATTEMPTS, StorageConflictError, type ExtractionContext, type TopicProjectionContext, type PersistentProfile } from '@diqier/stratagate'
import type { Session } from '@deepseek-ai/dsh-session'
import { SqliteStorage } from '@diqier/stratagate/sqlite'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { DshMetadataStore, TOPIC_BOOTSTRAP_WINDOW_CALLS } from '../src/metadata.js'

const roots: string[] = []
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function databasePath() {
  const root = await mkdtemp(join(tmpdir(), 'worker-128-')); roots.push(root)
  return join(root, 'memory.db')
}
const summary = async () => ({ l0Title: 'saved', l0Tags: [], l1Summary: 'saved', l2Keypoints: [], shouldExtract: false })
const models = {
  isReady: () => true, onAdaptersUpdated: () => () => {},
  runDetached: async <T>(_id: string, operation: () => Promise<T>) => operation(),
  summarizer: summary, extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
  graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
}
interface Worker { runBackgroundWorker(): Promise<void>; scheduleBackgroundWorker(delay: number): void }
function runtimeFor(database: string, overrides = {}, onError?: (error: unknown) => void) {
  const runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
    blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 },
  { ...models, ...overrides } as unknown as DshModelBridge, onError)
  return runtime
}
async function poll(runtime: StrataGateRuntime) { await (runtime as unknown as Worker).runBackgroundWorker() }
function manualWorker(database: string, overrides = {}, onError?: (error: unknown) => void) {
  const runtime = runtimeFor(database, {
    run: async (_session: Session, operation: () => Promise<unknown>) => operation(),
    ...overrides,
  }, onError)
  const internal = runtime as unknown as {
    backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined
    space(value: Session): Promise<StrataGate>
  }
  clearTimeout(internal.backgroundWorkerTimer); internal.backgroundWorkerTimer = undefined
  vi.spyOn(runtime as unknown as Worker, 'scheduleBackgroundWorker').mockImplementation(() => {})
  return { runtime, space: (session: Session) => internal.space(session) }
}

describe('Issue #128 indexed background discovery', () => {
  it.each(['summary', 'extraction'] as const)('does not schedule an exhausted %s after its final interrupted lease was recovered', async (kind) => {
    const database = await databasePath(); const clock = Date.now()
    const session = { id: 'final-attempt', header: { cwd: 'C:\\final-attempt' }, snapshotEvents: () => [] } as unknown as Session
    const model = vi.fn(summary)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const runtime = runtimeFor(database, { run: async (_session: Session, operation: () => Promise<unknown>) => operation(), summarizer: model })
    const worker = runtime as unknown as { backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined; scheduleBlockDerivation(session: Session, memory: StrataGate): void }
    clearTimeout(worker.backgroundWorkerTimer); worker.backgroundWorkerTimer = undefined
    vi.spyOn(runtime as unknown as Worker, 'scheduleBackgroundWorker').mockImplementation(() => {})
    const namespace = runtime.namespaceFor(session)
    const seed = StrataGate.inMemory({ blockTurnSize: 1, summarizer: summary })
    const block = (await seed.appendTurn({ user: 'final interrupted attempt', assistant: 'stored', threadId: String(session.id) })).sealedBlock!
    const snapshot = seed.exportSnapshot(); snapshot.blocks[0]!.processingStatus = 'pending'
    if (kind === 'extraction') snapshot.blocks[0]!.shouldExtract = true
    const job = { blockId: block.id, status: 'running' as const, attempts: DERIVATION_MAX_ATTEMPTS, lastError: null,
      nextRetryAt: null, updatedAt: new Date(clock - DERIVATION_LEASE_MS).toISOString(), leaseUntil: new Date(clock - 1).toISOString() }
    if (kind === 'summary') snapshot.summaryJobs = [job]
    else snapshot.extractionJobs = [job]
    const storage = new SqliteStorage({ filename: database })
    await storage.save(namespace, snapshot, 0); await storage.close(); await seed.close()
    const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: model })
    try {
      const jobs = kind === 'summary' ? memory.listSummaryJobs() : memory.listExtractionJobs()
      expect(jobs[0]).toMatchObject({ status: 'failed', attempts: DERIVATION_MAX_ATTEMPTS })
      for (let round = 0; round < 4; round++) worker.scheduleBlockDerivation(session, memory)
      expect(vi.getTimerCount()).toBe(0)
      expect(model).not.toHaveBeenCalled()
    } finally { await runtime.close(); await memory.close(); vi.useRealTimers() }
  })

  it('refreshes a same-revision heartbeat racing recovery and backs off the foreground retry before completing other work', async () => {
    const database = await databasePath(); const began = Date.now(); let clock = began
    const session = { id: 'other', header: { cwd: 'C:\\lease-cache' }, snapshotEvents: () => [] } as unknown as Session
    const model = vi.fn(summary); const errors = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const runtime = runtimeFor(database, { run: async (_session: Session, operation: () => Promise<unknown>) => operation(), summarizer: model }, errors)
    const worker = runtime as unknown as { backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined; scheduleBlockDerivation(session: Session, memory: StrataGate): void }
    clearTimeout(worker.backgroundWorkerTimer); worker.backgroundWorkerTimer = undefined
    vi.spyOn(runtime as unknown as Worker, 'scheduleBackgroundWorker').mockImplementation(() => {})
    const namespace = runtime.namespaceFor(session)
    const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: model, now: () => new Date(clock) })
    const writer = new SqliteStorage({ filename: database })
    try {
      const owner = (await memory.appendTurn({ user: 'owned by A', assistant: 'stored', threadId: 'owner' }, { deferDerivation: true })).sealedBlock!
      const other = (await memory.appendTurn({ user: 'work for B', assistant: 'stored', threadId: 'other' }, { deferDerivation: true })).sealedBlock!
      const state = memory.exportSnapshot(); const claim = state.summaryJobs.find(({ blockId }) => blockId === owner.id)!
      Object.assign(claim, { status: 'running', attempts: 1, leaseUntil: new Date(began + DERIVATION_LEASE_MS).toISOString() })
      await writer.save(namespace, state, memory.storageRevision); await memory.reloadFromStorage()
      await writer.renewDerivationLease(namespace, 'summary', owner.id, 1, claim.updatedAt, began + 100_000)
      clock = began + 399_999
      const read = SqliteStorage.prototype.loadDerivationLeases
      vi.spyOn(SqliteStorage.prototype, 'loadDerivationLeases').mockImplementationOnce(async function (this: SqliteStorage, namespace) {
        const old = await read.call(this, namespace)
        // The metadata snapshot was live at read time. A renews before its
        // deadline, then B's clock passes that deadline before recovery writes.
        await writer.renewDerivationLease(namespace, 'summary', owner.id, 1, claim.updatedAt, clock)
        clock += 2
        return old
      })
      const loads = vi.spyOn(SqliteStorage.prototype, 'load')
      const runs = vi.spyOn(memory, 'resumePendingWork')
      worker.scheduleBlockDerivation(session, memory)
      await vi.advanceTimersByTimeAsync(0)
      expect(runs).toHaveBeenCalledTimes(1)
      expect(model).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(memory.listSummaryJobs().find(({ blockId }) => blockId === owner.id)).toMatchObject({ status: 'running', attempts: 1,
        leaseUntil: new Date(began + 699_999).toISOString() })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(runs).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(runs).toHaveBeenCalledTimes(2)
      expect(model).toHaveBeenCalledTimes(1)
      expect(memory.listBlocks().find(({ id }) => id === other.id)?.processingStatus).toBe('ready')
      expect(errors).not.toHaveBeenCalled()
      expect(loads).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(runs).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers(); await runtime.close(); await memory.close(); await writer.close() }
  })

  it('loads zero full memories over ten polls of 100 idle namespaces, including large raw history', async () => {
    const database = await databasePath()
    // Prepare representative persisted history through one writer. Opening 100
    // separate connections tested migration/fixture cost, not idle discovery.
    const seed = StrataGate.inMemory({ blockTurnSize: 1, summarizer: summary })
    await seed.appendTurn({ user: 'raw history '.repeat(100), assistant: 'saved' })
    const storage = new SqliteStorage({ filename: database })
    try {
      for (let index = 0; index < 100; index++) {
        const snapshot = seed.exportSnapshot()
        if (index === 99) snapshot.blocks[0]!.l5Raw[0]!.content = 'raw history '.repeat(200_000)
        await storage.save(`idle:${index}`, snapshot, 0)
      }
    } finally { await seed.close(); await storage.close() }
    const loads = vi.spyOn(SqliteStorage.prototype, 'load')
    const opens = vi.spyOn(StrataGate, 'open')
    const runtime = runtimeFor(database)
    try {
      for (let round = 0; round < 10; round++) await poll(runtime)
      expect(loads).not.toHaveBeenCalled()
      expect(opens).not.toHaveBeenCalled()
      const db = new DatabaseSync(database)
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM background_work_schedule').get()).toEqual({ count: 0 })
        const plans = db.prepare("EXPLAIN QUERY PLAN SELECT namespace FROM background_work_schedule WHERE kind = 'core' AND due_at <= ?").all(Date.now())
        expect(JSON.stringify(plans)).toContain('background_work_due')
      } finally { db.close() }
    } finally { await runtime.close() }
  }, 30_000)

  it('recovers a sealable open tail after restart before any Job exists, then stays idle', async () => {
    const database = await databasePath()
    const seed = await StrataGate.open({ database, namespace: 'tail-only', blockTurnSize: 1 })
    await seed.appendTurn({ user: 'raw-only source', assistant: 'stored' }, { deferProcessing: true })
    expect(seed.listBlocks()).toHaveLength(0)
    expect(seed.listSummaryJobs()).toHaveLength(0)
    expect(seed.hasSealableTail()).toBe(true)
    await seed.close()
    const summarize = vi.fn(summary)
    const opens = vi.spyOn(StrataGate, 'open')
    const runtime = runtimeFor(database, { summarizer: summarize })
    try {
      await poll(runtime)
      expect(summarize).toHaveBeenCalledTimes(1)
      expect(opens).toHaveBeenCalledTimes(1)
      for (let round = 0; round < 5; round++) await poll(runtime)
      expect(opens).toHaveBeenCalledTimes(1)
      const storage = new SqliteStorage({ filename: database, readonly: true })
      try {
        const snapshot = (await storage.load('tail-only'))!.snapshot
        expect(snapshot.openTail).toHaveLength(0)
        expect(snapshot.blocks[0]!.processingStatus).toBe('ready')
      } finally { await storage.close() }
    } finally { await runtime.close() }
  })

  it('does not enumerate or load 1000 idle namespaces over repeated polls', async () => {
    const database = await databasePath()
    const storage = new SqliteStorage({ filename: database })
    const snapshot = StrataGate.inMemory({ blockTurnSize: 1 }).exportSnapshot()
    try { await storage.save('idle:0', snapshot, 0) }
    finally { await storage.close() }
    // Empty namespaces need only the persisted space header. Clone the real
    // saved header in one transaction instead of timing 1000 durable commits.
    const db = new DatabaseSync(database)
    try {
      const columns = (db.prepare("PRAGMA table_info('memory_spaces')").all() as Array<{ name: string }>)
        .map(row => row.name).filter(name => name !== 'namespace')
      const names = columns.map(name => `"${name}"`).join(', ')
      const insert = db.prepare(`INSERT INTO memory_spaces (namespace, ${names}) SELECT ?, ${names} FROM memory_spaces WHERE namespace = 'idle:0'`)
      db.exec('BEGIN IMMEDIATE')
      for (let index = 1; index < 1000; index++) insert.run(`idle:${index}`)
      // Each clone has the seed's empty job/event state, so its prepared
      // derived index is empty too. Index rebuilding has separate regressions.
      db.exec("DELETE FROM background_work_dirty WHERE namespace LIKE 'idle:%'")
      db.exec('COMMIT')
      expect(db.prepare('SELECT COUNT(*) AS count FROM memory_spaces').get()).toEqual({ count: 1000 })
    } finally { db.close() }
    const loads = vi.spyOn(SqliteStorage.prototype, 'load')
    const namespaces = vi.spyOn(SqliteStorage.prototype, 'listNamespaces')
    const runtime = runtimeFor(database)
    try {
      for (let round = 0; round < 10; round++) await poll(runtime)
      expect(loads).not.toHaveBeenCalled()
      expect(namespaces).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  }, 30_000)

  it('opens only the namespace with work and schedules Summary, Extraction, Graph while keeping legacy topicProjector retired', async () => {
    const database = await databasePath()
    for (const namespace of ['idle:a', 'idle:b', 'busy']) {
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: summary })
      if (namespace === 'busy') await seed.appendTurn({ user: 'use SQLite', assistant: 'saved' }, { deferDerivation: true })
      else await seed.appendTurn({ user: 'idle', assistant: 'saved' })
      await seed.close()
    }
    const calls = { summary: vi.fn(), extraction: vi.fn(), graph: vi.fn(), topic: vi.fn() }
    const opens = vi.spyOn(StrataGate, 'open')
    const runtime = runtimeFor(database, {
      summarizer: async () => { calls.summary(); return { ...(await summary()), shouldExtract: true } },
      extractor: async ({ target }: ExtractionContext) => {
        calls.extraction(); return { shouldExtract: true, reason: 'durable', events: [{ title: 'SQLite decision',
          summary: 'The project uses SQLite.', sourceMessageIds: [target.l5Raw[0]!.id] }] }
      },
      graphProjector: async () => { calls.graph(); return { reason: 'none', nodes: [], edges: [] } },
      topicProjector: async (context: TopicProjectionContext) => {
        calls.topic(); return { topics: [{ title: 'Project', description: 'Project decisions.',
          sourceEventIds: context.events.map(({ id }) => id), sections: [{ title: 'Decisions', sourceEventIds: context.events.map(({ id }) => id) }],
          overview: [] }] }
      },
    })
    try {
      const preview = await runtime.adminGraphControl('preview') as { token: string }
      await runtime.adminGraphControl('enable', preview.token)
      opens.mockClear()
      await poll(runtime)
      expect(calls.summary).toHaveBeenCalledTimes(1)
      expect(calls.extraction).toHaveBeenCalledTimes(1)
      expect(calls.graph).toHaveBeenCalledTimes(1)
      expect(calls.topic).not.toHaveBeenCalled()
      expect(opens.mock.calls.every(([options]) => options.namespace === 'busy')).toBe(true)
      expect(opens).toHaveBeenCalledTimes(1)
      await poll(runtime)
      expect(opens).toHaveBeenCalledTimes(1)
    } finally { await runtime.close() }
  })

  it('discovers a new task written by a separate OS process without a local wake hint', async () => {
    const database = await databasePath()
    const seed = await StrataGate.open({ database, namespace: 'seed', blockTurnSize: 1, summarizer: summary })
    await seed.appendTurn({ user: 'old raw source', assistant: 'saved' }); await seed.close()
    // Manual polls are the subject of this test. A slow child-process startup
    // must not let the real 250ms worker timer consume its task before we poll.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const runtime = runtimeFor(database)
    try {
      await poll(runtime)
      const loads = vi.spyOn(SqliteStorage.prototype, 'load')
      await promisify(execFile)(process.execPath, ['-e', `
        const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
        db.exec('BEGIN IMMEDIATE');
        for (const table of ['memory_spaces','blocks','messages','block_summary_jobs']) {
          const cols = db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name);
          db.exec('INSERT INTO ' + table + ' (' + cols.join(',') + ') SELECT ' + cols.map(col => col === 'namespace' ? "'external'" : col).join(',') + " FROM " + table + " WHERE namespace = 'seed'");
        }
        db.exec("UPDATE blocks SET processing_status = 'pending' WHERE namespace = 'external'; UPDATE block_summary_jobs SET status = 'pending', attempts = 0 WHERE namespace = 'external'; COMMIT"); db.close();
      `, database])
      expect(loads).not.toHaveBeenCalled()
      await poll(runtime)
      expect(loads.mock.calls.map(([namespace]) => namespace)).toEqual(['external'])
      const check = new SqliteStorage({ filename: database, readonly: true })
      try { expect((await check.load('external'))!.snapshot.summaryJobs[0]!.status).toBe('succeeded') }
      finally { await check.close() }
    } finally {
      try { await runtime.close() } finally { vi.useRealTimers() }
    }
  })

  it('wakes for a same-process committed task, and keeps model-unready jobs unclaimed', async () => {
    const database = await databasePath()
    let ready = false; let updated = () => {}
    const summarizer = vi.fn(summary)
    const runtime = runtimeFor(database, { isReady: () => ready, summarizer,
      onAdaptersUpdated: (listener: () => void) => { updated = listener; return () => {} } })
    const schedule = vi.spyOn(runtime as unknown as Worker, 'scheduleBackgroundWorker')
    try {
      const seed = await StrataGate.open({ database, namespace: 'new', blockTurnSize: 1 })
      await seed.appendTurn({ user: 'new task', assistant: 'saved' }, { deferDerivation: true }); await seed.close()
      expect(schedule).toHaveBeenCalledWith(0)
      await poll(runtime); expect(summarizer).not.toHaveBeenCalled()
      ready = true; updated()
      await vi.waitFor(() => expect(summarizer).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    } finally { await runtime.close() }
  })

  it('never wakes or loads idle historical namespaces for retired legacy Topic projection', async () => {
    const database = await databasePath()
    const seed = await StrataGate.open({ database, namespace: 'history', blockTurnSize: 1, summarizer: summary,
      graphEnabled: true, graphProjector: models.graphProjector })
    const block = (await seed.appendTurn({ user: 'historical decision', assistant: 'saved' })).sealedBlock!
    await seed.addEvent({ title: 'Historical decision', summary: 'An old project decision.',
      sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
    const graph = (await seed.claimNextGraphProjection())!; await seed.completeGraphProjection(graph.jobId, { reason: 'none', nodes: [], edges: [] })
    const snapshot = seed.exportSnapshot(); delete snapshot.memoryTopicState
    const storage = new SqliteStorage({ filename: database }); await storage.save('history', snapshot, seed.storageRevision); await storage.close(); await seed.close()
    const topic = vi.fn(async (context: TopicProjectionContext) => ({ topics: [{ title: 'History', description: 'Historical project.',
      sourceEventIds: context.events.map(({ id }) => id), sections: [{ title: 'Decisions', sourceEventIds: context.events.map(({ id }) => id) }], overview: [] }] }))
    const loads = vi.spyOn(SqliteStorage.prototype, 'load')
    const runtime = runtimeFor(database, { topicProjector: topic })
    try {
      await poll(runtime); await poll(runtime)
      expect(loads).not.toHaveBeenCalled()
      expect(topic).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it('does not write or record failure when Profile maintenance is cancelled in flight', async () => {
    const database = await databasePath()
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const maintainProfile = vi.fn(async (profile: PersistentProfile) => { started(); await gate; return { ...profile, responsePreferences: 'short' } })
    const runtime = runtimeFor(database, { maintainProfile })
    try {
      runtime.updatePersistentProfile('responsePreferences', 'x'.repeat(800), 'user_explicit')
      const before = runtime.profileMaintenanceSignal()
      const controller = new AbortController()
      const running = runtime.runProfileMaintenance(Date.now(), { signal: controller.signal })
      await entered
      controller.abort(new Error('stopped'))
      release()
      await expect(running).rejects.toThrow('stopped')
      expect(runtime.getPersistentProfile().responsePreferences).toBe('x'.repeat(800))
      expect(runtime.profileMaintenanceSignal()).toEqual(before)
    } finally { release?.(); await runtime.close() }
  })

  it('does not write or record failure when the active check detects auto Dreaming was disabled', async () => {
    const database = await databasePath()
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let enabled = true
    const runtime = runtimeFor(database, { maintainProfile: async (profile: PersistentProfile) => {
      started(); await gate; return { ...profile, responsePreferences: 'short' }
    } })
    try {
      runtime.updatePersistentProfile('responsePreferences', 'x'.repeat(800), 'user_explicit')
      const before = runtime.profileMaintenanceSignal()
      const running = runtime.runProfileMaintenance(Date.now(), { assertActive: () => { if (!enabled) throw new Error('auto disabled') } })
      await entered
      enabled = false
      release()
      await expect(running).rejects.toThrow('auto disabled')
      expect(runtime.getPersistentProfile().responsePreferences).toBe('x'.repeat(800))
      expect(runtime.profileMaintenanceSignal()).toEqual(before)
    } finally { release?.(); await runtime.close() }
  })

  it('does not run Profile maintenance from the background worker even when capacity is due', async () => {
    const database = await databasePath()
    const maintainProfile = vi.fn(async (profile: PersistentProfile) => ({ ...profile, responsePreferences: '简洁。' }))
    const runtime = runtimeFor(database, { maintainProfile })
    try {
      runtime.updatePersistentProfile('responsePreferences', 'x'.repeat(800), 'user_explicit')
      expect(runtime.profileMaintenanceSignal()).toMatchObject({ due: true, totalLength: 800, overloadedFields: ['responsePreferences'], retryPending: false })
      const loads = vi.spyOn(SqliteStorage.prototype, 'load')
      await poll(runtime)
      expect(runtime.getPersistentProfile().responsePreferences).toBe('x'.repeat(800))
      expect(maintainProfile).not.toHaveBeenCalled()
      expect(loads).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it('yields an owned background handle when a live session opens the namespace and finishes remaining work on the shared space', async () => {
    const database = await databasePath()
    const session = { id: 'live-session', header: { cwd: 'C:\\yield-owned' }, snapshotEvents: () => [] } as unknown as Session
    const errors = vi.fn()
    let releaseFirst: (() => void) | undefined
    let extractionCalls = 0
    const extractor = vi.fn(async () => {
      extractionCalls += 1
      if (extractionCalls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      return { shouldExtract: false, reason: 'none', events: [] }
    })
    const { runtime, space } = manualWorker(database, {
      summarizer: async () => ({ ...(await summary()), shouldExtract: true }),
      extractor,
    }, errors)
    let firstPoll: Promise<void> | undefined
    try {
      const namespace = runtime.namespaceFor(session)
      const seed = await StrataGate.open({
        database, namespace, blockTurnSize: 1,
        summarizer: async () => ({ ...(await summary()), shouldExtract: true }),
      })
      try {
        for (let index = 0; index < 4; index++) {
          await seed.appendTurn({ user: `earlier ${index}`, assistant: 'stored', threadId: 'earlier' })
        }
      } finally { await seed.close() }

      firstPoll = poll(runtime)
      await vi.waitFor(() => expect(extractor).toHaveBeenCalledTimes(1), { timeout: 5_000 })

      const live = await space(session)
      releaseFirst?.()
      await firstPoll

      expect(errors).not.toHaveBeenCalled()
      expect(extractor).toHaveBeenCalledTimes(1)
      expect(live.listBlocks().filter((block) => block.processingStatus === 'ready')).toHaveLength(1)

      const opens = vi.spyOn(StrataGate, 'open')
      await poll(runtime)
      expect(opens).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(extractor).toHaveBeenCalledTimes(4)
      expect(live.listBlocks().every((block) => block.processingStatus === 'ready')).toBe(true)
    } finally {
      releaseFirst?.()
      await firstPoll?.catch(() => {})
      await runtime.close()
    }
  })

  it('aborts an owned background pass cleanly on StorageConflictError and reloads live space on prior progress', async () => {
    const database = await databasePath()
    const session = { id: 'live-writer', header: { cwd: 'C:\\conflict-owned' }, snapshotEvents: () => [] } as unknown as Session
    const errors = vi.fn()
    let releaseFirst: (() => void) | undefined
    let extractionCalls = 0
    const extractor = vi.fn(async () => {
      extractionCalls += 1
      if (extractionCalls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      return { shouldExtract: false, reason: 'none', events: [] }
    })
    const { runtime, space } = manualWorker(database, {
      summarizer: async () => ({ ...(await summary()), shouldExtract: true }),
      extractor,
    }, errors)
    let external: StrataGate | undefined
    let firstPoll: Promise<void> | undefined
    try {
      const namespace = runtime.namespaceFor(session)
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
      let firstBlockId!: string
      try {
        for (let index = 0; index < 3; index++) {
          const sealed = (await seed.appendTurn({ user: `backlog ${index}`, assistant: 'stored', threadId: 'earlier' }, { deferDerivation: true })).sealedBlock!
          if (index === 0) firstBlockId = sealed.id
        }
      } finally { await seed.close() }

      // Owned handle commits summary + extraction claim for block #0 before pausing in extractor.
      external = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
      firstPoll = poll(runtime)
      await vi.waitFor(() => expect(extractor).toHaveBeenCalledTimes(1), { timeout: 5_000 })

      const live = await space(session)
      await external.reloadFromStorage()
      await external.appendTurn({ user: 'external message', assistant: 'stored', threadId: 'external' }, { deferDerivation: true })

      const commitRecords = vi.spyOn(SqliteStorage.prototype, 'commitRecords')
      releaseFirst?.()
      await firstPoll

      // Single failed commit aborts cleanly; finally still reloads live to the latest durable revision.
      expect(commitRecords).toHaveBeenCalledTimes(1)
      expect(commitRecords.mock.calls[0]![2].kind).toBe('extraction-complete')
      expect(extractor).toHaveBeenCalledTimes(1)
      expect(errors).not.toHaveBeenCalled()
      expect(live.storageRevision).toBe(external.storageRevision)
      commitRecords.mockRestore()

      const opens = vi.spyOn(StrataGate, 'open')
      await poll(runtime)
      expect(opens).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(live.listBlocks()).toHaveLength(4)
      expect(live.listBlocks().find((block) => block.id === firstBlockId)!.processingStatus).toBe('pending')
      expect(live.listExtractionJobs().find((job) => job.blockId === firstBlockId)).toMatchObject({ status: 'running', attempts: 1 })
      expect(live.listBlocks().filter((block) => block.id !== firstBlockId).every((block) => block.processingStatus === 'ready')).toBe(true)
    } finally {
      releaseFirst?.()
      await firstPoll?.catch(() => {})
      await external?.close()
      await runtime.close()
    }
  })

  it('reloads a shared live space on external StorageConflictError during background polling', async () => {
    const database = await databasePath()
    const session = { id: 'shared-space', header: { cwd: 'C:\\conflict-shared' }, snapshotEvents: () => [] } as unknown as Session
    const errors = vi.fn()
    let releaseFirst: (() => void) | undefined
    let extractionCalls = 0
    const extractor = vi.fn(async () => {
      extractionCalls += 1
      if (extractionCalls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      return { shouldExtract: false, reason: 'none', events: [] }
    })
    const { runtime, space } = manualWorker(database, {
      summarizer: async () => ({ ...(await summary()), shouldExtract: true }),
      extractor,
    }, errors)
    let external: StrataGate | undefined
    let firstPoll: Promise<void> | undefined
    try {
      const namespace = runtime.namespaceFor(session)
      const seed = await StrataGate.open({
        database, namespace, blockTurnSize: 1,
        summarizer: async () => ({ ...(await summary()), shouldExtract: true }),
      })
      let firstBlockId!: string
      try {
        for (let index = 0; index < 3; index++) {
          const sealed = (await seed.appendTurn({ user: `queued ${index}`, assistant: 'stored', threadId: 'earlier' })).sealedBlock!
          if (index === 0) firstBlockId = sealed.id
        }
      } finally { await seed.close() }

      external = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
      const live = await space(session)
      firstPoll = poll(runtime)
      await vi.waitFor(() => expect(extractor).toHaveBeenCalledTimes(1), { timeout: 5_000 })

      await external.reloadFromStorage()
      await external.appendTurn({ user: 'external write', assistant: 'stored', threadId: 'external' }, { deferDerivation: true })

      const commitRecords = vi.spyOn(SqliteStorage.prototype, 'commitRecords')
      releaseFirst?.()
      await firstPoll

      expect(commitRecords).toHaveBeenCalledTimes(1)
      expect(commitRecords.mock.calls[0]![2].kind).toBe('extraction-complete')
      expect(extractor).toHaveBeenCalledTimes(1)
      expect(errors).not.toHaveBeenCalled()
      expect(live.storageRevision).toBe(external.storageRevision)
      commitRecords.mockRestore()

      await poll(runtime)
      expect(errors).not.toHaveBeenCalled()
      expect(live.listBlocks()).toHaveLength(4)
      expect(live.listBlocks().find((block) => block.id === firstBlockId)!.processingStatus).toBe('pending')
      expect(live.listBlocks().filter((block) => block.id !== firstBlockId).every((block) => block.processingStatus === 'ready')).toBe(true)
    } finally {
      releaseFirst?.()
      await firstPoll?.catch(() => {})
      await external?.close()
      await runtime.close()
    }
  })

  it('does not invoke retired legacy topicProjector during background polling', async () => {
    const database = await databasePath()
    const session = { id: 'topic-conflict', header: { cwd: 'C:\\topic-conflict' }, snapshotEvents: () => [] } as unknown as Session
    const errors = vi.fn()
    const topicProjector = vi.fn(async (context: TopicProjectionContext) => ({
      topics: [{ title: 'Topic', description: 'Decisions', sourceEventIds: context.events.map(({ id }) => id), overview: [] }],
    }))
    const { runtime, space } = manualWorker(database, { summarizer: summary, topicProjector }, errors)
    try {
      const namespace = runtime.namespaceFor(session)
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: summary })
      try {
        const block = (await seed.appendTurn({ user: 'topic source', assistant: 'stored', threadId: 'earlier' })).sealedBlock!
        await seed.addEvent({ title: 'Topic decision', summary: 'Durable topic fact.', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      } finally { await seed.close() }

      const live = await space(session)
      await poll(runtime)

      expect(topicProjector).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(live.listTopicProjectionJobs().filter((job) => job.status === 'failed')).toHaveLength(0)
    } finally { await runtime.close() }
  })

  it('recovers when space(session) hits StorageConflictError while persisting buffered model responses', async () => {
    const database = await databasePath()
    const session = { id: 'space-handoff', header: { cwd: 'C:\\space-handoff' }, snapshotEvents: () => [] } as unknown as Session
    const errors = vi.fn()
    let bumped = false
    let namespace = ''
    const { runtime, space } = manualWorker(database, {
      takeSuccessfulResponses: () => {
        if (bumped) return []
        bumped = true
        const db = new DatabaseSync(database)
        try { db.prepare('UPDATE memory_spaces SET revision = revision + 1 WHERE namespace = ?').run(namespace) } finally { db.close() }
        return [{ id: 'resp-1', kind: 'extractor', response: '{"shouldExtract":false}', createdAt: new Date().toISOString() }]
      },
    }, errors)
    try {
      namespace = runtime.namespaceFor(session)
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: summary })
      const initialRevision = seed.storageRevision
      await seed.close()

      const live = await space(session)
      expect(errors).not.toHaveBeenCalled()
      expect(live.storageRevision).toBe(initialRevision + 1)
    } finally { await runtime.close() }
  })
})
