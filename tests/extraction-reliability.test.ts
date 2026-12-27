import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  estimateTokens,
  ExtractionPausedError,
  StrataGate,
  type ExtractionCheckpoint,
  type ExtractionContext,
  type MemoryBlock,
  type RawMessage,
} from '@diqier/stratagate'
import { describe, expect, it, vi } from 'vitest'
import { DshModelBridge } from '../src/llm.js'
import { splitExtractionSlice, type ExtractionSlice } from '../src/extraction-batches.js'

const stamp = '2026-10-29T20:00:00+08:00'
const message = (content: string, id = 'source'): RawMessage => ({ id, role: 'user', content, createdAt: stamp })
function context(messages: RawMessage[], overrides: Partial<ExtractionContext> = {}): ExtractionContext {
  return {
    previous: null,
    next: null,
    timeline: [],
    target: {
      id: 'block', sequence: 1, startTurn: 1, endTurn: 1, createdAt: stamp,
      l3Condensed: '', l4Readable: '', l5Raw: messages, shouldExtract: true, processingStatus: 'pending',
      pointerCurrentLevel: 5, pointerAnchorLevel: 5, pointerAnchorBlockPosition: 1, lastLiftedAt: null, lastLiftedBy: null,
    } as MemoryBlock,
    ...overrides,
  }
}
function output(messages: RawMessage[]) {
  return { shouldExtract: true, reason: 'fixture facts', events: messages.map(source => ({
    title: source.content.slice(0, 80), summary: source.content.slice(0, 120), scope: 'project', sourceMessageIds: [source.id],
  })) }
}
interface FixtureResponse {
  value?: unknown
  finish?: 'max-tokens'
  error?: string
  usage?: TokenUsage
  toolName?: string
}
function fixture(respond: (request: any, index: number) => FixtureResponse, window?: number) {
  const calls: any[] = []
  const ctx = { logger: { warn: vi.fn() }, llm: {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] }, ...(window ? { context: { contextWindow: window } } : {}) }),
    stream: (request: any) => (async function* () {
      calls.push(request)
      const response = respond(request, calls.length)
      if (response.error) throw new Error(response.error)
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'mock',
        name: response.toolName ?? request.tool_choice?.function?.name ?? 'stratagate_extract_event_cards',
        argumentsDelta: JSON.stringify(response.value),
      }
      if (response.usage) yield { type: 'usage', usage: response.usage }
      yield { type: 'finish', reason: { kind: response.finish ?? 'stop' } }
    })(),
  } } as unknown as Context
  const bridge = new DshModelBridge(ctx, { database: ':memory:', namespaceMode: 'session', namespacePrefix: 'test',
    globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2_048 })
  const session = { id: 'reliability', requestHeader: () => ({ config: { provider: 'mock', model: 'mock' } }) } as unknown as Session
  return {
    bridge,
    session,
    calls,
    extract: (source: ExtractionContext) => bridge.run(session, () => bridge.extractor(source)),
  }
}
const payload = (request: any) => JSON.parse(request.messages[0].content[0].text)
const empty = { shouldExtract: false, reason: 'No facts in this fixture.', events: [] }

describe('bounded Event extraction (mock provider, not live semantic accuracy)', () => {
  it('uses one generous-output request (32,768) for an ordinary Block', async () => {
    const model = fixture(request => ({ value: output(payload(request).target.messages) }))
    expect((await model.extract(context([message('Use SQLite.')]))).events).toHaveLength(1)
    expect(model.calls).toHaveLength(1)
    expect(model.calls[0].maxTokens).toBe(32_768)
  })

  it('extracts a large 6-turn Block (~40k estimated tokens) in one single call under the 256K default window', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({
      id: `m_${index}`,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `第 ${index + 1} 条长对话记录：` + '企微实时回复会话细节与上下文记录。'.repeat(180),
      createdAt: stamp,
    }))
    const totalTokens = estimateTokens(JSON.stringify(messages))
    expect(totalTokens).toBeGreaterThan(35_000)

    const longTimeline = Array.from({ length: 10 }, (_, index) => ({
      id: `evt_hist_${index}`,
      title: `历史事件 ${index}`,
      summary: '用于验证邻居和历史提示在 256K 窗口下不再被 3,000 token 过早裁光。'.repeat(12),
      temporal: {},
    }))
    const model = fixture(request => ({
      value: {
        shouldExtract: true,
        reason: 'large block extracted in one shot',
        events: [{ title: '企微回复策略', summary: '整块一次提取完成', scope: 'project', sourceMessageIds: ['M1'] }],
      },
      usage: { inputTokens: totalTokens, outputTokens: 180, totalTokens: totalTokens + 180 },
    }))
    const result = await model.extract(context(messages, { timeline: longTimeline }))
    expect(model.calls).toHaveLength(1)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]!.sourceMessageIds).toEqual(['m_0'])
    expect(payload(model.calls[0]).timeline).toHaveLength(10)
  })

  it('rejects complete but token-limited JSON, splits, and retains every independent fact', async () => {
    const sources = Array.from({ length: 4 }, (_, i) => message(`fact ${i}`, `source_${i}`))
    const model = fixture((request, index) => index === 1
      ? { value: output([message('incomplete result')]), finish: 'max-tokens' }
      : { value: output(payload(request).target.messages) })
    const result = await model.extract(context(sources))
    expect(result.events.map(event => event.summary)).toEqual(sources.map(source => source.content))
    expect(result.events.map(event => event.sourceMessageIds)).toEqual(sources.map(source => [source.id]))
    expect(model.calls).toHaveLength(3)
    expect(model.bridge.takeSuccessfulResponses()).toHaveLength(2)
    expect(payload(model.calls[1]).target.fragment.afterContextOnly).toContain('fact 2')
    expect(payload(model.calls[2]).allowedSourceMessageIds).toEqual(['source_2', 'source_3'])
  })

  it('splits huge Chinese text before sending when exceeding advertised route window, without losing or changing any source character', async () => {
    const source = '保留全部原文，包含更正和取消。😀\n'.repeat(3_000)
    const model = fixture(() => ({ value: empty }), 16_000)
    expect(await model.extract(context([message(source)]))).toMatchObject({ shouldExtract: false, events: [] })
    expect(model.calls.length).toBeGreaterThan(1)
    expect(model.calls.map(request => payload(request).target.messages[0].content).join('')).toBe(source)
    for (const request of model.calls) {
      const input = estimateTokens(JSON.stringify({ system: request.system, tools: request.tools, messages: request.messages }))
      expect(input + request.maxTokens + 1_024).toBeLessThanOrEqual(16_000)
    }
  })

  it('preserves tool evidence and surrogate pairs when splitting a single large message', () => {
    const source = { ...message('😀'.repeat(500)), toolCalls: [{ name: 'test', result: { finalFact: '工具已验证' } }] }
    const slice: ExtractionSlice = { messages: [source], before: '', after: '', depth: 0 }
    const [left, right] = splitExtractionSlice(slice)
    expect([...left.messages, ...right.messages].map(item => item.content).join(''))
      .toBe(source.content + '\n[Tool evidence, JSON]\n' + JSON.stringify(source.toolCalls))
    expect(left.messages[0]!.id).toBe(source.id)
    expect(right.messages[0]!.id).toBe(source.id)
    expect(left.messages[0]!.content).not.toMatch(/[\uD800-\uDBFF]$/)
  })

  it.each(['HTTP 429', 'authentication failed', 'socket closed'])('does not fan out a provider failure: %s', async error => {
    const model = fixture(() => ({ error }))
    await expect(model.extract(context([message('fact 1'), message('fact 2', 'second')]))).rejects.toThrow(error)
    expect(model.calls).toHaveLength(1)
  })

  it('reconciles real streamed usage per call and does not abort on the retired 262,144 reserved-token ceiling', async () => {
    const savedCheckpoints: ExtractionCheckpoint[] = []
    const sources = Array.from({ length: 16 }, (_, i) => message(`fact ${i}`, `id_${i}`))
    const model = fixture(request => {
      const sliceMessages = payload(request).target.messages
      // Split down to pairs (7 internal splits + 8 leaves = 15 calls; old 15 * 32,768 = 491,520 would have blown 262,144).
      if (sliceMessages.length > 2) {
        return {
          value: empty,
          finish: 'max-tokens',
          usage: { inputTokens: 1_200, outputTokens: 400, cacheReadTokens: 200, totalTokens: 1_800 },
        }
      }
      return {
        value: output(sliceMessages),
        usage: { inputTokens: 900, outputTokens: 150, cacheReadTokens: 100, totalTokens: 1_150 },
      }
    })
    const result = await model.extract(context(sources, {
      checkpoint: {
        initial: null,
        save: async (cp) => { savedCheckpoints.push(structuredClone(cp)) },
      },
    }))
    expect(result.events).toHaveLength(16)
    expect(model.calls).toHaveLength(15)
    const lastCheckpoint = savedCheckpoints.at(-1)!
    // 7 split calls * 1,800 + 8 leaf calls * 1,150 = 21,800 real tokens (nowhere near 15 * 32,768!).
    expect(lastCheckpoint.usedTokens).toBe(7 * 1_800 + 8 * 1_150)
    expect(lastCheckpoint.totalCalls).toBe(15)
    expect(Object.keys(lastCheckpoint.completedSlices)).toHaveLength(8)
  })

  it('pauses cleanly at the 32-call per-wave guard and completes all 64 facts across resumable SQLite waves with zero duplicate slice calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stratagate-extract-waves-'))
    const dbPath = join(dir, 'memory.db')
    const seenSliceKeys = new Set<string>()
    let duplicateSliceCalls = 0
    const buildModel = () => fixture(request => {
      const sliceMessages = payload(request).target.messages
      const sliceKey = sliceMessages.map((item: RawMessage) => item.id).join(',')
      if (seenSliceKeys.has(sliceKey)) duplicateSliceCalls += 1
      seenSliceKeys.add(sliceKey)
      return sliceMessages.length > 1
        ? { value: empty, finish: 'max-tokens', usage: { inputTokens: 800, outputTokens: 300, totalTokens: 1_100 } }
        : { value: output(sliceMessages), usage: { inputTokens: 500, outputTokens: 120, totalTokens: 620 } }
    })
    let memory1: StrataGate | undefined
    let memory2: StrataGate | undefined
    try {
      const model1 = buildModel()
      memory1 = await StrataGate.open({
        database: dbPath,
        namespace: 'waves',
        blockTurnSize: 32,
        disableElementProjection: true,
        summarizer: async () => ({ l0Title: '64 facts', l0Tags: [], l1Summary: '64 facts', l2Keypoints: [], shouldExtract: true }),
        extractor: model1.extract,
      })
      for (let i = 0; i < 32; i += 1) {
        await memory1.appendTurn({ user: `user fact ${i}`, assistant: `assistant fact ${i}` }, { deferDerivation: true })
      }
      await memory1.resumePendingWork()
      expect(model1.calls).toHaveLength(32)
      expect(memory1.listEvents()).toEqual([])
      expect(memory1.listBlocks()[0]!.processingStatus).toBe('pending')
      const pausedJob = memory1.listExtractionJobs()[0]!
      expect(pausedJob.status).toBe('pending')
      expect(pausedJob.attempts).toBe(0)
      expect(pausedJob.checkpoint?.pauseCount).toBe(1)
      expect(Object.keys(pausedJob.checkpoint?.completedSlices ?? {}).length).toBeGreaterThan(0)
      await memory1.close()
      memory1 = undefined

      // Simulate full process restart and resume across remaining waves.
      const model2 = buildModel()
      memory2 = await StrataGate.open({
        database: dbPath,
        namespace: 'waves',
        blockTurnSize: 32,
        disableElementProjection: true,
        summarizer: async () => ({ l0Title: '64 facts', l0Tags: [], l1Summary: '64 facts', l2Keypoints: [], shouldExtract: true }),
        extractor: model2.extract,
      })
      let waves = 1
      while (memory2.listBlocks()[0]!.processingStatus !== 'ready' && waves < 8) {
        await memory2.resumePendingWork()
        waves += 1
      }
      expect(memory2.listBlocks()[0]!.processingStatus).toBe('ready')
      expect(memory2.listEvents()).toHaveLength(64)
      expect(memory2.listExtractionJobs()[0]).toMatchObject({ status: 'succeeded' })
      expect(memory2.listExtractionJobs()[0]!.checkpoint).toBeUndefined()
      expect(duplicateSliceCalls).toBe(0)
    } finally {
      await memory1?.close()
      await memory2?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists completed leaf slices to SQLite before a later slice fails, survives restart, and resumes without re-running completed slices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stratagate-extract-restart-'))
    const dbPath = join(dir, 'memory.db')
    let failSecondHalf = true
    const calledKeys: string[] = []
    const buildModel = () => fixture(request => {
      const sliceMessages = payload(request).target.messages
      const key = sliceMessages.map((item: RawMessage) => item.content).join('|')
      calledKeys.push(key)
      if (sliceMessages.length > 2) return { value: empty, finish: 'max-tokens' }
      if (failSecondHalf && key.includes('fact 03')) return { error: 'socket closed' }
      return { value: output(sliceMessages), usage: { inputTokens: 600, outputTokens: 100, totalTokens: 700 } }
    })
    let memory1: StrataGate | undefined
    let memory2: StrataGate | undefined
    try {
      const model1 = buildModel()
      memory1 = await StrataGate.open({
        database: dbPath,
        namespace: 'restart',
        blockTurnSize: 2,
        disableElementProjection: true,
        summarizer: async () => ({ l0Title: '4 facts', l0Tags: [], l1Summary: '4 facts', l2Keypoints: [], shouldExtract: true }),
        extractor: model1.extract,
      })
      await memory1.appendTurn({ user: 'fact 01', assistant: 'fact 02' }, { deferDerivation: true })
      await memory1.appendTurn({ user: 'fact 03', assistant: 'fact 04' }, { deferDerivation: true })
      await memory1.resumePendingWork()
      expect(model1.calls).toHaveLength(3)
      expect(memory1.listEvents()).toEqual([])
      expect(memory1.listBlocks()[0]!.processingStatus).toBe('pending')
      const failedJob = memory1.listExtractionJobs()[0]!
      expect(failedJob).toMatchObject({ status: 'failed', attempts: 1, lastError: expect.stringContaining('socket closed') })
      expect(failedJob.checkpoint?.splitSliceIds).toEqual(['0'])
      expect(Object.keys(failedJob.checkpoint?.completedSlices ?? {})).toEqual(['0.L'])
      const blockId = memory1.listBlocks()[0]!.id
      await memory1.close()
      memory1 = undefined

      // Full reopen simulating process restart.
      failSecondHalf = false
      const model2 = buildModel()
      memory2 = await StrataGate.open({
        database: dbPath,
        namespace: 'restart',
        blockTurnSize: 2,
        disableElementProjection: true,
        summarizer: async () => ({ l0Title: '4 facts', l0Tags: [], l1Summary: '4 facts', l2Keypoints: [], shouldExtract: true }),
        extractor: model2.extract,
      })
      await memory2.retryEventExtraction(blockId)
      // Must NOT re-call root ('0') or completed slice ('0.L') — ONLY '0.R'!
      expect(model2.calls).toHaveLength(1)
      expect(payload(model2.calls[0]).target.messages.map((m: RawMessage) => m.content)).toEqual(['fact 03', 'fact 04'])
      expect(memory2.listEvents().map(event => event.summary)).toEqual(['fact 01', 'fact 02', 'fact 03', 'fact 04'])
      expect(memory2.listBlocks()[0]!.processingStatus).toBe('ready')
      expect(memory2.listExtractionJobs()[0]!.status).toBe('succeeded')
      expect(memory2.listExtractionJobs()[0]!.checkpoint).toBeUndefined()
    } finally {
      await memory1?.close()
      await memory2?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('shares one elapsed-time budget across slices and marks zero-progress timeout as non-retryable without retry storm', async () => {
    const start = Date.now()
    const time = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      const model = fixture(() => { time.mockReturnValue(start + 360_001); return { value: empty, finish: 'max-tokens' } })
      await expect(model.extract(context([message('fact 1'), message('fact 2', 'second')]))).rejects.toThrow(ExtractionPausedError)
      expect(model.calls).toHaveLength(1)

      // Zero-progress pause inside StrataGate must fail with nextRetryAt = null (no 3x retry storm).
      const memory = StrataGate.inMemory({
        blockTurnSize: 1,
        disableElementProjection: true,
        summarizer: async () => ({ l0Title: 'timeout', l0Tags: [], l1Summary: 'timeout', l2Keypoints: [], shouldExtract: true }),
        extractor: async (ctx) => {
          throw new ExtractionPausedError('Event extraction shared call/time budget exhausted; original Block remains pending', {
            madeProgress: false,
            checkpoint: {
              version: 1,
              blockInputHash: 'hash',
              completedSlices: {},
              splitSliceIds: [],
              usedTokens: 0,
              totalCalls: 0,
              updatedAt: stamp,
            },
          })
        },
      })
      await memory.appendTurn({ user: 'a', assistant: 'b' }, { deferDerivation: true })
      await memory.resumePendingWork()
      expect(memory.listExtractionJobs()[0]).toMatchObject({ status: 'failed', nextRetryAt: null })
      await memory.close()
    } finally { time.mockRestore() }
  })

  it('invalidates stale checkpoint when block derivation input hash changes', async () => {
    const model = fixture(request => ({ value: output(payload(request).target.messages) }))
    const staleCheckpoint: ExtractionCheckpoint = {
      version: 1,
      blockInputHash: 'outdated-hash',
      completedSlices: {
        '0': {
          sliceId: '0',
          inputHash: 'outdated-slice-hash',
          events: [{ title: 'stale', summary: 'stale', scope: 'project', sourceBlockId: 'block', sourceMessageIds: ['source'] }],
          exactKeys: ['stale'],
          actualTokens: 100,
          completedAt: stamp,
        },
      },
      splitSliceIds: [],
      usedTokens: 100,
      totalCalls: 1,
      updatedAt: stamp,
    }
    const result = await model.extract(context([message('fresh fact')], {
      checkpoint: { initial: staleCheckpoint, save: async () => {} },
    }))
    expect(model.calls).toHaveLength(1)
    expect(result.events[0]!.summary).toBe('fresh fact')
  })

  it('keeps full ~35K summarizer and ~30K dailyLetter payloads untrimmed under the 256K default window', async () => {
    const summarizerMessages = Array.from({ length: 6 }, (_, index) => ({
      id: `sum_${index}`,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `SUM_${index}_` + '完整块摘要内容不应在 256K 默认窗口下被提前截断。'.repeat(240),
      createdAt: stamp,
    }))
    expect(estimateTokens(JSON.stringify(summarizerMessages))).toBeGreaterThan(30_000)
    const sumModel = fixture(() => ({
      toolName: 'stratagate_summarize_block',
      value: { l0Title: '完整摘要', l0Tags: ['完整'], l1Summary: '未截断。', l2Keypoints: ['要点'], shouldExtract: false },
    }))
    await sumModel.bridge.run(sumModel.session, () => sumModel.bridge.summarizer(summarizerMessages))
    const sentSummaryText = sumModel.calls[0].messages[0].content[0].text as string
    expect(sentSummaryText).not.toContain('…[omitted]…')
    expect(JSON.parse(sentSummaryText).messages).toHaveLength(6)

    const letterMessages = Array.from({ length: 30 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `LETTER_${index}_` + '每日来信同样按 256K 默认窗口处理，不在 18K 提前砍碎。'.repeat(35),
    }))
    expect(estimateTokens(JSON.stringify(letterMessages))).toBeGreaterThan(25_000)
    const letterModel = fixture(() => ({
      toolName: 'stratagate_write_daily_letter',
      value: { title: '晚安信', paragraphs: ['完整回顾今天。'], signature: 'StrataGate' },
    }))
    await letterModel.bridge.run(letterModel.session, () => letterModel.bridge.writeDailyLetter({ date: '2026-12-25', messages: letterMessages }, ''))
    const sentLetterText = letterModel.calls[0].messages[0].content[0].text as string
    expect(sentLetterText).not.toContain('…[omitted]…')
    expect(JSON.parse(sentLetterText).messages).toHaveLength(30)
  })

  it('fails without a provider call when even fixed instructions exceed the model window', async () => {
    const model = fixture(() => ({ value: empty }), 1_024)
    await expect(model.extract(context([message('x')]))).rejects.toThrow('cannot split')
    expect(model.calls).toHaveLength(0)
  })

  it('does not convert invalid source IDs to a successful empty result', async () => {
    const model = fixture(() => ({ value: output([message('wrong source', 'neighbor')]) }))
    await expect(model.extract(context([message('fact')]))).rejects.toThrow('invalid evidence or source IDs')
    expect(model.calls).toHaveLength(2)
  })

  it('keeps the whole Block pending and writes no partial Events if a later slice fails, then skips completed slices on retry', async () => {
    let fail = true
    const model = fixture((request, index) => index === 1 ? { value: empty, finish: 'max-tokens' }
      : index === 2 || !fail ? { value: output(payload(request).target.messages) } : { error: 'socket closed' })
    const memory = StrataGate.inMemory({ blockTurnSize: 1, disableElementProjection: true,
      summarizer: async () => ({ l0Title: 'facts', l0Tags: [], l1Summary: 'facts', l2Keypoints: [], shouldExtract: true }),
      extractor: model.extract })
    await memory.appendTurn({ user: 'fact one', assistant: 'fact two' }, { deferDerivation: true })
    await memory.resumePendingWork()
    expect(model.calls).toHaveLength(3)
    expect(memory.listEvents()).toEqual([])
    expect(memory.listBlocks()[0]).toMatchObject({ processingStatus: 'pending' })
    expect(memory.listBlocks()[0]!.l5Raw.map(item => item.content)).toEqual(['fact one', 'fact two'])
    expect(memory.listExtractionJobs()[0]).toMatchObject({ status: 'failed', attempts: 1, lastError: expect.stringContaining('socket closed') })
    expect(memory.listExtractionJobs()[0]!.nextRetryAt).not.toBeNull()
    fail = false
    await memory.retryEventExtraction(memory.listBlocks()[0]!.id)
    // Only the failed right slice runs on retry (call #4); root split and left slice come from checkpoint.
    expect(model.calls).toHaveLength(4)
    expect(memory.listEvents()).toHaveLength(2)
    expect(memory.listBlocks()[0]!.processingStatus).toBe('ready')
    expect(memory.listExtractionJobs()[0]!.status).toBe('succeeded')
    expect(memory.listExtractionJobs()[0]!.checkpoint).toBeUndefined()
    await memory.close()
  })
})
