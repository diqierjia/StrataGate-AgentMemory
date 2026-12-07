import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { StrataGate } from '@diqier/stratagate'
import { StrataGateRuntime } from '../src/runtime.js'
import type { DshModelBridge } from '../src/llm.js'
import { handleAdminRequest } from '../src/web.js'

describe('Dreaming failed job recovery', () => {
  it('shares concurrent recovery, stops after close, and caps each attempt at one model call', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-recovery-interrupt-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:interrupt'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: async () => { throw new Error('old') } })
      for (let i = 0; i < 2; i++) await memory.appendTurn({ user: `Source ${i}`, assistant: 'Saved' })
      await memory.close()
      const db = new DatabaseSync(database)
      db.prepare('UPDATE block_summary_jobs SET attempts = 3, next_retry_at = NULL WHERE namespace = ?').run(namespace)
      db.close()
      let release!: () => void; let entered!: () => void
      const started = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const summarizer = vi.fn(async () => { entered(); await gate; throw new Error('still failing') })
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, summarizer,
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      const recover = () => (runtime as any).recoverFailedJobsForDreaming(namespace)
      const first = recover(); const second = recover()
      await started
      const closing = runtime.close(); release()
      const [a, b] = await Promise.all([first, second]); await closing
      expect(a).toEqual(b)
      expect(a.retried).toBe(1)
      expect(summarizer).toHaveBeenCalledTimes(1)
      const reopened = await StrataGate.open({ database, namespace })
      try {
        expect(reopened.listSummaryJobs().filter(job => job.lastError === 'still failing')[0]).toMatchObject({ attempts: 3, nextRetryAt: null })
        expect(reopened.listSummaryJobs()).toHaveLength(2)
      } finally { await reopened.close() }
    } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('limits a Dreaming recovery pass to 20 failed jobs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-recovery-limit-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:limit'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer: async () => { throw new Error('old') } })
      for (let i = 0; i < 21; i++) await memory.appendTurn({ user: `Source ${i}`, assistant: 'Saved' })
      await memory.close()
      const db = new DatabaseSync(database)
      db.prepare('UPDATE block_summary_jobs SET attempts = 3, next_retry_at = NULL WHERE namespace = ?').run(namespace); db.close()
      const summarizer = vi.fn(async () => { throw new Error('still failing') })
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, summarizer,
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      const result = await (runtime as any).recoverFailedJobsForDreaming(namespace)
      expect(result).toMatchObject({ retried: 20, recovered: 0, remainingFailed: 21 })
      expect(summarizer).toHaveBeenCalledTimes(20)
    } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }) }
  }, 30_000)

  it.each([true, false])('retries a current topic before Dreaming reserves the directory (success=%s)', async success => {
    const directory = await mkdtemp(join(tmpdir(), 'sg-topic-recovery-'))
    const database = join(directory, 'memory.db'); const namespace = 'isolated:topic-recovery'
    let runtime: StrataGateRuntime | undefined
    try {
      const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1,
        summarizer: async () => ({ l0Title: 'source', l0Tags: [], l1Summary: 'source', l2Keypoints: [], shouldExtract: false }) })
      await memory.appendTurn({ user: 'Topic source', assistant: 'Saved' })
      const block = memory.listBlocks()[0]!
      await memory.addEvent({ title: 'Topic event', summary: 'Retained', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      const job = (await memory.claimNextTopicProjection())!
      await memory.failTopicProjection(job.jobId, new Error('original failure'))
      expect(memory.exportSnapshot().memoryTopicState!.jobs.find(item => item.id === job.jobId)?.lastError).toBe('worker-failed')
      await memory.close()
      const db = new DatabaseSync(database)
      const row = db.prepare('SELECT state_json FROM memory_topic_state WHERE namespace = ?').get(namespace) as { state_json: string }
      const state = JSON.parse(row.state_json); const failed = state.jobs.find((item: any) => item.id === job.jobId)
      failed.attempts = 3; failed.nextRetryAt = null
      db.prepare('UPDATE memory_topic_state SET state_json = ? WHERE namespace = ?').run(JSON.stringify(state), namespace)
      db.close()
      const projector = vi.fn(async (input: any) => {
        if (!success) throw new Error('topic model failed')
        const ids = input.events.map((event: any) => event.id)
        return { topics: [{ title: 'Topic', description: 'Topic', sourceEventIds: ids,
          sections: [{ title: 'Details', sourceEventIds: ids }], overview: [] }] }
      })
      const models = { isReady: () => true, onAdaptersUpdated: () => () => {}, topicProjector: projector,
        dreamingStep: async () => ({ tool: 'finish', args: {} }),
        runDetached: (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as DshModelBridge
      runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1,
        blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
      ;(runtime as unknown as { dreamingScope: 'memory' }).dreamingScope = 'memory'
      const status = await runtime.adminDreamingControl(namespace, 'start') as any
      expect(status.run.failedJobRecovery).toEqual({ settled: 1, retried: 1, recovered: success ? 1 : 0, remainingFailed: success ? 0 : 1 })
      expect(projector).toHaveBeenCalledTimes(1)
      const jobs = (await runtime.adminSnapshot(namespace))!.memoryTopicState!.jobs
      expect(jobs.find(item => item.id === job.jobId)?.superseded).toBe(true)
      expect(jobs.filter(item => !item.superseded).at(-1)).toMatchObject(success ? { status: 'completed' } : { status: 'failed', nextRetryAt: null })
      if (!success) {
        let response = ''; const res = { statusCode: 0, setHeader: () => {}, end: (body: string) => { response = body } }
        await handleAdminRequest(runtime, { method: 'GET', url: '/api/stratagate/overview' }, res)
        const detail = JSON.parse(response).namespaces.find((item: any) => item.namespace === namespace).failedJobDetails.find((item: any) => item.kind === 'topic-projection')
        expect(detail.lastError).toBe('worker-failed: topic worker failed')
      }
    } finally { await runtime?.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it.each([true, false])('settles dead work and makes one bounded summary attempt (success=%s)', async success => {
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
      db.prepare("UPDATE block_summary_jobs SET attempts = 3, next_retry_at = NULL WHERE namespace = ?").run(namespace)
      const job = { id: 'dead', status: 'failed', attempts: 3, nextRetryAt: null, sourceEventIds: ['missing'], projectorVersion: 1,
        priority: 1, nodeIds: [], edgeIds: [], reason: null, lastError: 'dead source', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
      const live = { ...job, id: 'paused', sourceEventIds: [event.id], lastError: 'paused graph' }
      db.prepare("INSERT INTO graph_state (namespace, nodes_json, edges_json, jobs_json, updated_at) VALUES (?, '[]', '[]', ?, ?) ON CONFLICT(namespace) DO UPDATE SET jobs_json=excluded.jobs_json")
        .run(namespace, JSON.stringify([job, live]), '2026-01-01T00:00:00Z')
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
      ;(runtime as unknown as { dreamingScope: 'memory' }).dreamingScope = 'memory'
      const status = await runtime.adminDreamingControl(namespace, 'start') as any
      expect(status.run.failedJobRecovery).toEqual({ settled: 1, retried: 1, recovered: success ? 1 : 0, remainingFailed: success ? 1 : 2 })
      expect(summarize).toHaveBeenCalledTimes(1)
      const snapshot = (await runtime.adminSnapshot(namespace))!
      expect(snapshot.graphProjectionJobs.find(item => item.id === 'dead')?.dismissedAt).toBeTruthy()
      expect(snapshot.graphProjectionJobs.find(item => item.id === 'paused')).toMatchObject({ status: 'failed', lastError: 'paused graph' })
      expect(snapshot.summaryJobs[0]).toMatchObject(success ? { status: 'succeeded' } : { status: 'failed', lastError: 'retry model failed', nextRetryAt: null })
      expect(snapshot.blocks[0]!.l5Raw[0]!.content).toBe('Keep this source')
      let response = ''; const res = { statusCode: 0, setHeader: () => {}, end: (body: string) => { response = body } }
      await handleAdminRequest(runtime, { method: 'POST', url: '/api/stratagate/jobs/dismiss',
        body: { namespace, kind: 'graph-projection', id: 'paused' } }, res)
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(response)).toEqual({ dismissed: 1 })
      if (!success) {
        await handleAdminRequest(runtime, { method: 'POST', url: '/api/stratagate/jobs/dismiss', body: { namespace, dismissAll: true } }, res)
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
