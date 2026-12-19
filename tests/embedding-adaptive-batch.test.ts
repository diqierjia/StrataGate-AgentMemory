import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import type { StrataGate } from '@diqier/stratagate'
import { resolveConfig } from '../src/config.js'
import { EmbeddingBridge } from '../src/embedding.js'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const MODEL = 'text-embedding-v4'
const embeddingConfig = { embeddingUrl: 'http://dashscope.example/v1', embeddingKey: 'ek', embeddingModel: MODEL }

const fakeModels = {
  isReady: () => false,
  onAdaptersUpdated: () => () => {},
  summarizer: async () => ({ l0Title: 'turns', l0Tags: [], l1Summary: 'turns', l2Keypoints: [], shouldExtract: false }),
  extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
  projector: async () => ({ reason: 'none', changes: [] }),
  graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
  run: async <T>(_session: unknown, task: () => Promise<T>): Promise<T> => task(),
} as unknown as DshModelBridge

const session = {
  id: 'adaptive-batch-session',
  header: { id: 'adaptive-batch-session', version: 0, createdAt: 0, cwd: 'C:\\work\\project' },
  snapshotEvents: () => [],
  eventAt: () => undefined,
  deriveMessages: () => [{
    id: 'current-user', role: 'user', content: [{ type: 'text', text: 'remembered topic' }], source: { kind: 'user' },
  }],
} as unknown as Session

function makeResponse(status: number, body: unknown): Response {
  const ok = status >= 200 && status < 300
  return {
    ok,
    status,
    json: async () => body,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  } as unknown as Response
}

async function fixture(extra: Record<string, unknown> = {}, onIngestError?: (error: unknown) => void) {
  const root = await mkdtemp(join(tmpdir(), 'stratagate-adaptive-embed-'))
  roots.push(root)
  const runtime = new StrataGateRuntime(resolveConfig({
    database: join(root, 'memory.db'),
    namespaceMode: 'project',
    namespacePrefix: 'dsh',
    globalNamespace: 'global',
    blockTurnSize: 1,
    ...extra,
  }), fakeModels, onIngestError)
  const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
  return { runtime, memory }
}

describe('Issue #265 P1: adaptive embedding batching and failure diagnostics', () => {
  it('validates embeddingBatchSize in resolveConfig', () => {
    expect(resolveConfig({ database: ':memory:', embeddingBatchSize: 10 }).embeddingBatchSize).toBe(10)
    expect(() => resolveConfig({ database: ':memory:', embeddingBatchSize: 0 })).toThrow(/embeddingBatchSize/)
    expect(() => resolveConfig({ database: ':memory:', embeddingBatchSize: 300 })).toThrow(/embeddingBatchSize/)
    expect(() => resolveConfig({ database: ':memory:', embeddingBatchSize: 3.5 })).toThrow(/embeddingBatchSize/)
  })

  it('auto-bisects HTTP 400 batch-limit rejections (e.g., DashScope <=10) and remembers the working limit', async () => {
    const batchSizes: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { input: string[] }
      batchSizes.push(body.input.length)
      if (body.input.length > 10) {
        return makeResponse(400, { error: { code: 'InvalidParameter', message: 'batch size must not exceed 10' } })
      }
      return makeResponse(200, { data: body.input.map((_, i) => ({ embedding: [1, i, 0] })) })
    }))

    const bridge = new EmbeddingBridge(resolveConfig({ database: ':memory:', ...embeddingConfig }))
    expect(bridge.effectiveBatchLimit).toBe(20)

    const texts = Array.from({ length: 20 }, (_, i) => `event text ${i}`)
    const first = await bridge.embedEventsAdaptive(texts)
    expect(first.writtenCount).toBe(20)
    expect(first.error).toBeUndefined()
    expect(first.reducedBatchLimit).toEqual({ from: 20, to: 10 })
    expect(batchSizes).toEqual([20, 10, 10])
    expect(bridge.effectiveBatchLimit).toBe(10)

    // Subsequent sweeps use 10 directly with zero HTTP 400 errors.
    batchSizes.length = 0
    const second = await bridge.embedEventsAdaptive(Array.from({ length: 15 }, (_, i) => `more ${i}`))
    expect(second.writtenCount).toBe(15)
    expect(second.reducedBatchLimit).toBeUndefined()
    expect(batchSizes).toEqual([10, 5])
  })

  it('respects explicit embeddingBatchSize without probing larger batches', async () => {
    const batchSizes: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { input: string[] }
      batchSizes.push(body.input.length)
      return makeResponse(200, { data: body.input.map(() => ({ embedding: [1, 0] })) })
    }))

    const bridge = new EmbeddingBridge(resolveConfig({ database: ':memory:', ...embeddingConfig, embeddingBatchSize: 6 }))
    const res = await bridge.embedEventsAdaptive(Array.from({ length: 14 }, (_, i) => `t${i}`))
    expect(res.writtenCount).toBe(14)
    expect(batchSizes).toEqual([6, 6, 2])
  })

  it('preserves partial successes when a later chunk hits HTTP 429', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls += 1
      const body = JSON.parse(String(init.body)) as { input: string[] }
      if (calls === 1) return makeResponse(200, { data: body.input.map(() => ({ embedding: [1, 0] })) })
      return makeResponse(429, { error: { message: 'rate limit exceeded' } })
    }))

    const bridge = new EmbeddingBridge(resolveConfig({ database: ':memory:', ...embeddingConfig, embeddingBatchSize: 5 }))
    const res = await bridge.embedEventsAdaptive(Array.from({ length: 10 }, (_, i) => `t${i}`))
    expect(res.writtenCount).toBe(5)
    expect(res.vectors.slice(0, 5).every((v) => v !== null)).toBe(true)
    expect(res.vectors.slice(5).every((v) => v === null)).toBe(true)
    expect(res.error).toMatchObject({ kind: 'http', status: 429 })
  })

  it('stops probing on single-item 400 and records diagnostics + throttled warning on backfill failure', async () => {
    const warnings: Error[] = []
    const { runtime, memory } = await fixture(embeddingConfig, (err) => {
      if (err instanceof Error) warnings.push(err)
    })
    try {
      await memory.appendTurn({ user: 'Seed turn', assistant: 'Ok', threadId: 't1' }, { deferDerivation: true })
      const block = memory.listBlocks()[0]!
      const ids: string[] = []
      for (let i = 0; i < 4; i++) {
        ids.push((await memory.addEvent({
          title: `E${i}`, summary: `Body ${i}`, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
        })).id)
      }

      let fetchCalls = 0
      vi.stubGlobal('fetch', vi.fn(async () => {
        fetchCalls += 1
        return makeResponse(400, { error: { message: 'invalid model name' } })
      }))

      const backfill = (runtime as unknown as { backfillEventVectors: (m: StrataGate, ids: string[]) => Promise<void> }).backfillEventVectors.bind(runtime)
      await backfill(memory, ids)
      // 4 -> 2 -> 1 -> stops (3 calls total, no 4-item storm)
      expect(fetchCalls).toBe(3)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]!.message).toContain('HTTP 400')

      // Second consecutive failure arms escalating backoff and suppresses duplicate warnings.
      await backfill(memory, ids)
      expect(warnings).toHaveLength(1)
      const callsAfterSecond = fetchCalls

      // Third immediate call is skipped due to backoff.
      await backfill(memory, ids)
      expect(fetchCalls).toBe(callsAfterSecond)

      // Switching model resets learned limits and backoff cleanly.
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { input: string[] }
        return makeResponse(200, { data: body.input.map(() => ({ embedding: [1, 0, 0] })) })
      }))
      runtime.adminSetVectorSettings({ embeddingModel: 'fixed-model' })
      await backfill(memory, ids)
      expect(memory.listEventFloat32Vectors('fixed-model').size).toBe(4)
    } finally {
      await runtime.close()
    }
  })

  it('backfills 25 passive events against a DashScope-like <=10 endpoint end-to-end without silent 0% coverage', async () => {
    const batchSizes: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { input: string[] }
      batchSizes.push(body.input.length)
      if (body.input.length > 10) {
        return makeResponse(400, { error: { code: 'InvalidParameter', message: 'max batch size is 10' } })
      }
      return makeResponse(200, { data: body.input.map(() => ({ embedding: [0.6, 0.8, 0] })) })
    }))

    const { runtime, memory } = await fixture(embeddingConfig)
    try {
      await memory.appendTurn({ user: 'Bulk history', assistant: 'Ok', threadId: 't1' }, { deferDerivation: true })
      const block = memory.listBlocks()[0]!
      const ids: string[] = []
      for (let i = 0; i < 25; i++) {
        ids.push((await memory.addEvent({
          title: `Memory ${i}`, summary: `Detail ${i}`, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
        })).id)
      }

      const backfill = (runtime as unknown as { backfillEventVectors: (m: StrataGate, ids: string[]) => Promise<void> }).backfillEventVectors.bind(runtime)
      await backfill(memory, ids)
      expect(memory.listEventFloat32Vectors(MODEL).size).toBe(20)
      expect(batchSizes).toEqual([20, 10, 10])

      // Reset cooldown for next sweep of the remaining 5 events.
      ;(runtime as unknown as { vectorBackfillLastRunAt: number }).vectorBackfillLastRunAt = 0
      batchSizes.length = 0
      await backfill(memory, ids.slice(20))
      expect(memory.listEventFloat32Vectors(MODEL).size).toBe(25)
      expect(batchSizes).toEqual([5])
    } finally {
      await runtime.close()
    }
  })
})
