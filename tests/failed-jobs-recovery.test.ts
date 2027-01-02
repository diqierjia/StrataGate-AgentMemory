import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { StrataGate, MemoryTopicDirectory, MEMORY_TOPIC_PROJECTOR_VERSION } from '@diqier/stratagate'
import { StrataGateRuntime } from '../src/runtime.js'
import type { DshModelBridge } from '../src/llm.js'
import { handleAdminRequest } from '../src/web.js'
import { listDreamingFailedJobs } from '../src/dreaming.js'

describe('Dreaming agent-driven failed job handling', () => {
  it('fences Topic recovery against a changed, paused or expired Dreaming claim', () => {
    const now = '2026-12-01T00:00:00.000Z'
    const claim = { id: 'run', owner: 'owner', epoch: 1 }
    const run = { ...claim, status: 'running', leaseUntil: '2026-12-01T00:01:00.000Z' }
    const make = (overrides: Record<string, unknown> = {}) => {
      const directory = new MemoryTopicDirectory()
      directory.restore({ topics: [], projectedVersions: {}, jobs: [{ id: 'job', status: 'completed', topicIds: ['topic'] }],
        bootstrap: { projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION }, dreaming: { ...run, ...overrides } } as any)
      return directory
    }
    expect(make().complete('job', {} as any, [], now, claim)).toEqual({ topicIds: ['topic'] })
    expect(() => make({ id: 'other' }).complete('job', {} as any, [], now, claim)).toThrow(/source-changed/)
    expect(() => make({ status: 'paused' }).complete('job', {} as any, [], now, claim)).toThrow(/source-changed/)
    expect(() => make({ leaseUntil: now }).complete('job', {} as any, [], now, claim)).toThrow(/source-changed/)
    expect(() => make({ owner: 'other' }).claim([], now, 'all', 'job', claim)).toThrow(/source-changed/)
  })
  it('classifies waiting and version-deferred jobs without hiding them after an upgrade', () => {
    const updatedAt = '2026-12-01T00:00:00Z'
    const job = (blockId: string, attempts: number, nextRetryAt: string | null) => ({ blockId, status: 'failed', attempts,
      nextRetryAt, updatedAt, lastError: 'failure' })
    const memory = {
      listSummaryJobs: () => [job('terminal', 3, null), job('waiting', 1, '2027-01-01T00:00:00Z'), job('deferred', 3, null)],
      listExtractionJobs: () => [], listGraphProjectionJobs: () => [], listTopicProjectionJobs: () => [],
      listFailedJobDeferrals: () => ({ ['block-summary\0deferred']: { version: '1', reason: 'suspected bug', updatedAt } }),
    } as unknown as StrataGate
    expect(listDreamingFailedJobs(memory, '1').map(item => item.category)).toEqual(['terminal', 'waiting', 'deferred'])
    expect(listDreamingFailedJobs(memory, '2').map(item => item.category)).toEqual(['terminal', 'waiting', 'terminal'])
  })
  it('settles stale jobs deterministically on start without blindly retrying failed jobs in a hardcoded loop', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-recovery-no-loop-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:no-loop'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: async () => { throw new Error('old') } })
      for (let i = 0; i < 21; i++) await memory.appendTurn({ user: `Source ${i}`, assistant: 'Saved' })
      await memory.close()
      const db = new DatabaseSync(database)
      db.prepare('UPDATE block_summary_jobs SET attempts = 3, next_retry_at = NULL WHERE namespace = ?').run(namespace)
      db.close()
      const summarizer = vi.fn(async () => { throw new Error('should not be called automatically') })
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, summarizer,
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      const [a, b] = await Promise.all([
        (runtime as any).recoverFailedJobsForDreaming(namespace),
        (runtime as any).recoverFailedJobsForDreaming(namespace),
      ])
      expect(a).toEqual(b)
      expect(a).toEqual({ settled: 0, retried: 0, recovered: 0, remainingFailed: 21 })
      expect(summarizer).not.toHaveBeenCalled()
    } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('omits retired legacy topic-projection jobs from Dreaming briefing and overview failure banners', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-topic-recovery-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:topic-recovery'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1,
        summarizer: async () => ({ l0Title: 'source', l0Tags: [], l1Summary: 'source', l2Keypoints: [], shouldExtract: false }) })
      await memory.appendTurn({ user: 'Topic source', assistant: 'Saved' })
      const block = memory.listBlocks()[0]!
      await memory.addEvent({ title: 'Topic event', summary: 'Retained', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      await memory.close()
      const db = new DatabaseSync(database)
      db.exec(`DROP TABLE dreaming_state;
        CREATE TABLE memory_topic_state(namespace TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE memory_topics(namespace TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE memory_topic_jobs(namespace TEXT NOT NULL, id TEXT, position INTEGER, payload_json TEXT, lease_until TEXT);
        CREATE TABLE memory_topic_versions(namespace TEXT NOT NULL, kind TEXT, entry_key TEXT, version TEXT);
        PRAGMA user_version = 15; UPDATE memory_spaces SET schema_version = 15;`)
      db.prepare('INSERT INTO memory_topic_state VALUES (?, ?, ?)').run(namespace, JSON.stringify({ storageFormat: 2 }), '2026-01-01')
      db.prepare('INSERT INTO memory_topic_jobs VALUES (?, ?, ?, ?, ?)').run(namespace, 'old-failure', 0,
        JSON.stringify({ id: 'old-failure', status: 'failed', attempts: 3, lastError: 'original failure' }), null)
      db.close()
      const projector = vi.fn(async () => ({ topics: [] }))
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, topicProjector: projector,
        dreamingStep: async () => ({ tool: 'finish', args: {} }),
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      runtime.setDreamingHost({
        open: async () => 'session-topic',
        run: async () => {},
        close: async () => {},
      }, 'memory')
      const status = await runtime.adminDreamingControl(namespace, 'start') as any
      const run = status.run
      expect(run.failedJobRecovery).toEqual({ settled: 0, retried: 0, recovered: 0, remainingFailed: 0 })
      expect(projector).not.toHaveBeenCalled()

      // Dreaming opening briefing surfaces directoryMd + warehouse, not retired topic-projection failures
      const ctx = await runtime.dreamingContext(namespace, run.id)
      const payload = ctx.payload as any
      expect(payload.failedJobsCount).toBeUndefined()
      expect(payload.warehouse.total).toBe(1)

      let response = ''; const res = { statusCode: 0, setHeader: () => {}, end: (body: string) => { response = body } }
      await handleAdminRequest(runtime, { method: 'GET', url: '/api/stratagate/overview' }, res)
      const nsRow = JSON.parse(response).namespaces.find((item: any) => item.namespace === namespace)
      expect(nsRow.failedJobDetails.some((item: any) => item.kind === 'topic-projection')).toBe(false)
    } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it.each([true, false])('settles dead jobs on start and lets Dreaming search, retry, or dismiss live failed jobs (success=%s)', async success => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-recovery-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:recovery'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1,
        summarizer: async () => { throw new Error('original failure') } })
      await memory.appendTurn({ user: 'Keep this source', assistant: 'Saved' })
      const block = memory.listBlocks()[0]!
      const event = await memory.addEvent({ title: 'Retained event', summary: 'Memory remains', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      await memory.close()
      const db = new DatabaseSync(database)
      db.prepare('UPDATE block_summary_jobs SET attempts = 3, next_retry_at = NULL WHERE namespace = ?').run(namespace)
      const deadJob = { id: 'dead', status: 'failed', attempts: 3, nextRetryAt: null, sourceEventIds: ['missing'], projectorVersion: 1,
        priority: 1, nodeIds: [], edgeIds: [], reason: null, lastError: 'dead source', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
      const pausedJob = { ...deadJob, id: 'paused', sourceEventIds: [event.id], lastError: 'paused graph' }
      db.prepare("INSERT INTO graph_state (namespace, nodes_json, edges_json, jobs_json, updated_at) VALUES (?, '[]', '[]', ?, ?) ON CONFLICT(namespace) DO UPDATE SET jobs_json=excluded.jobs_json")
        .run(namespace, JSON.stringify([deadJob, pausedJob]), '2026-01-01T00:00:00Z')
      db.close()
      const summarize = vi.fn(async () => {
        if (!success) throw new Error('retry model failed')
        return { l0Title: 'source', l0Tags: [], l1Summary: 'source', l2Keypoints: [], shouldExtract: false }
      })
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, summarizer: summarize,
        dreamingStep: async () => ({ tool: 'finish', args: {} }),
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      runtime.setDreamingHost({
        open: async () => 'session-recovery',
        run: async () => {},
        close: async () => {},
      }, 'memory')
      const status = await runtime.adminDreamingControl(namespace, 'start') as any
      const run = status.run
      // Dead graph job settled automatically; live jobs handed to Dreaming without blind retries
      expect(run.failedJobRecovery).toEqual({ settled: 1, retried: 0, recovered: 0, remainingFailed: 2 })
      expect(summarize).not.toHaveBeenCalled()

      // Agent lists failed jobs via unified dreaming_search(kind: 'failed_jobs')
      const searched = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_search',
        args: { kind: 'failed_jobs' },
      }, run.epoch) as any
      expect(searched.total).toBe(2)
      expect(searched.items.map((item: any) => item.kind).sort()).toEqual(['block-summary', 'graph-projection'])

      const deferred = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_write', args: { target: 'job', kind: 'defer', jobKind: 'graph-projection', id: 'paused', reason: '疑似程序问题' },
      }, run.epoch) as any
      expect(deferred).toMatchObject({ kind: 'defer', id: 'paused' })
      expect((await runtime.adminDreamingStatus(namespace) as any).run.changedBatches).toBe(run.changedBatches)
      const deferredList = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_search', args: { kind: 'failed_jobs', status: 'deferred', jobKind: 'graph-projection' },
      }, run.epoch) as any
      expect(deferredList.items).toHaveLength(1)
      const duringDeferral = await StrataGate.open({ database, namespace })
      try { expect(duringDeferral.listFailedJobDeferrals()['graph-projection\0paused']).toMatchObject({ reason: '疑似程序问题' }) }
      finally { await duringDeferral.close() }

      // Retrying paused graph job returns a clear non-fatal notice when graph is disabled
      const skippedGraph = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_write',
        args: { target: 'job', kind: 'retry', jobKind: 'graph-projection', id: 'paused' },
      }, run.epoch) as any
      expect(skippedGraph).toMatchObject({ target: 'job', kind: 'retry', jobKind: 'graph-projection', id: 'paused', recovered: false })

      // Agent decides to retry the failed block-summary job once
      const retrySummary = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_write',
        args: { target: 'job', kind: 'retry', jobKind: 'block-summary', id: block.id },
      }, run.epoch) as any
      expect(retrySummary).toMatchObject({ target: 'job', kind: 'retry', jobKind: 'block-summary', id: block.id, recovered: success, remainingFailed: success ? 1 : 2 })
      expect(summarize).toHaveBeenCalledTimes(1)

      // Agent decides to dismiss the paused graph job via dreaming_write(target: 'job', kind: 'dismiss')
      const dismissedGraph = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_write',
        args: { target: 'job', kind: 'dismiss', jobKind: 'graph-projection', id: 'paused', reason: 'graph disabled' },
      }, run.epoch) as any
      expect(dismissedGraph).toMatchObject({ target: 'job', kind: 'dismiss', jobKind: 'graph-projection', id: 'paused', dismissed: 1, remainingFailed: success ? 0 : 1 })
      const duplicateDismiss = await runtime.dreamingExecute(namespace, run.id, {
        tool: 'dreaming_write', args: { target: 'job', kind: 'dismiss', jobKind: 'graph-projection', id: 'paused' },
      }, run.epoch) as any
      expect(duplicateDismiss.dismissed).toBe(0)
      const recoveryStatus = (await runtime.adminDreamingStatus(namespace) as any).run
      expect(recoveryStatus.changedBatches).toBe(run.changedBatches)
      expect(recoveryStatus.failedJobRecovery).toMatchObject({ deferred: 1, dismissed: 1, retried: 1, recovered: success ? 1 : 0 })

      const snapshot = (await runtime.adminSnapshot(namespace))!
      expect(snapshot.graphProjectionJobs.find(item => item.id === 'dead')?.dismissedAt).toBeTruthy()
      expect(snapshot.graphProjectionJobs.find(item => item.id === 'paused')?.dismissedAt).toBeTruthy()
      expect(snapshot.summaryJobs[0]).toMatchObject(success ? { status: 'succeeded' } : { status: 'failed', lastError: 'retry model failed', nextRetryAt: null })
      expect(snapshot.blocks[0]!.l5Raw[0]!.content).toBe('Keep this source')

      // Manual HTTP dismiss endpoint continues to work for any remaining failures
      if (!success) {
        let response = ''; const res = { statusCode: 0, setHeader: () => {}, end: (body: string) => { response = body } }
        await handleAdminRequest(runtime, { method: 'POST', url: '/api/stratagate/jobs/dismiss', body: { namespace, dismissAll: true } }, res)
        expect(res.statusCode).toBe(200)
        expect(JSON.parse(response)).toEqual({ dismissed: 1 })
      }
      const reopened = await StrataGate.open({ database, namespace })
      try {
        expect(reopened.listGraphProjectionJobs().find(item => item.id === 'paused')?.dismissedAt).toBeTruthy()
        if (!success) expect(reopened.listSummaryJobs()[0]!.dismissedAt).toBeTruthy()
        expect(reopened.listBlocks()[0]!.l5Raw[0]!.content).toBe('Keep this source')
      } finally { await reopened.close() }
    } finally {
      await runtime?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
