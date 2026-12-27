import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import { ExtractionPausedError } from '@diqier/stratagate'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { containsCredentials, DiagnosticsRecorder, diagnosticCategory, diagnosticText, formatLocalDay, observeModelStream } from '../src/diagnostics.js'

const scope = { namespace: 'test:one', stage: 'extractor' as const }
const route = { provider: 'test', model: 'test' }
async function consume(stream: AsyncIterable<StreamChunk>) { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }

describe('local operational diagnostics', () => {
  it.each(['Bearer abc', 'Token abc', 'basic abcdefgh', 'token mysecret', 'Bearer abc!def', 'Token abc!def', 'Authorization: basic a', 'password=a', 'Password=ab'])('fully redacts %s', value => {
    expect(containsCredentials(value)).toBe(true)
    expect(diagnosticText(value)).toBe('[credential]')
  })
  it.each(['Token 预算 2000', 'token 消耗', 'Token budget', 'Token budget.', 'Basic 认证', 'basic authentication', '(Token limit)'])('keeps ordinary documentation: %s', value => {
    expect(containsCredentials(value)).toBe(false)
    expect(diagnosticText(value)).toBe(value)
  })
  it('distinguishes shared budget pauses from timeouts, provider errors and user cancellation', () => {
    const paused = new ExtractionPausedError('paused', { madeProgress: false, checkpoint: { version: 1, blockInputHash: 'x', completedSlices: {}, splitSliceIds: [], usedTokens: 0, totalCalls: 0, updatedAt: '' } })
    expect(diagnosticCategory(paused)).toBe('budget-paused')
    expect(diagnosticCategory(Object.assign(new Error('Event extraction shared call/time budget exhausted'), { name: 'AbortError' }))).toBe('budget-paused')
    expect(diagnosticCategory('Event extraction shared token budget exhausted')).toBe('budget-paused')
    expect(diagnosticCategory(new Error('timed out after 20ms'))).toBe('timeout')
    expect(diagnosticCategory(new Error('HTTP 429'))).toBe('rate-limit')
    expect(diagnosticCategory(new Error('HTTP 401'))).toBe('authentication')
    expect(diagnosticCategory(new Error('ECONNRESET'))).toBe('network')
    expect(diagnosticCategory(new DOMException('cancelled', 'AbortError'))).toBe('cancelled')
  })

  it.each(['reason', 'plain', 'finish', 'paused'])('records shared budget %s cancellation', async ending => {
    const recorder = new DiagnosticsRecorder(':memory:')
    const text = 'Event extraction shared call/time budget exhausted; original Block remains pending'
    try {
      const stream = consume(observeModelStream(recorder, { ...scope }, route, async function* () {
        if (ending === 'finish') { yield { type: 'finish', reason: { kind: 'aborted', failure: { message: text } } } as StreamChunk; return }
        if (ending === 'paused') throw new ExtractionPausedError(text, { madeProgress: false, checkpoint: { version: 1, blockInputHash: 'x', completedSlices: {}, splitSliceIds: [], usedTokens: 0, totalCalls: 0, updatedAt: '' } })
        throw Object.assign(new Error(ending === 'plain' ? 'aborted' : text), { name: 'AbortError' })
      }))
      if (ending === 'finish') await stream
      else await expect(stream).rejects.toThrow()
      const result = recorder.snapshot(scope.namespace)
      expect(result.totals).toMatchObject({ modelCancelled: 1, modelFailed: 0 })
      expect(result.records[0]?.category).toBe(ending === 'plain' ? 'cancelled' : 'budget-paused')
    } finally { recorder.close() }
  })

  it('discounts legacy daily cache reads before and after merging new usage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'diagnostics-legacy-'))
    const filename = join(directory, 'memory.db')
    const recorder = new DiagnosticsRecorder(filename)
    try {
      recorder.todayStageUsage('dreamingStep')
      const db = new DatabaseSync(filename)
      const version = String(createRequire(import.meta.url)('../package.json').version)
      db.prepare('INSERT INTO stratagate_dsh_diagnostic_daily VALUES (?, ?, ?, ?, ?, ?)').run(
        'legacy', formatLocalDay(Date.now()), 'dreamingStep', '', version,
        JSON.stringify({ totalTokens: 1000, cacheReadTokens: 800, modelCalls: 1 }),
      )
      expect(recorder.todayStageUsage('dreamingStep')).toMatchObject({ reportedTokens: 280, rawReportedTokens: 1000, cacheReadTokens: 800 })
      recorder.record({ namespace: 'legacy', stage: 'dreamingStep' }, { totalTokens: 120, inputTokens: 10, outputTokens: 10, cacheReadTokens: 100, modelCalls: 1 })
      expect(recorder.todayStageUsage('dreamingStep').reportedTokens).toBe(310)
      recorder.flush()
      expect(recorder.todayStageUsage('dreamingStep')).toMatchObject({ reportedTokens: 310, rawReportedTokens: 1120, cacheReadTokens: 900, calls: 2 })
      db.close()
    } finally { recorder.close(); await rm(directory, { recursive: true, force: true }) }
  })
  it('weights cached reads per call and uses the same local day before and after flushing', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 8, 23, 30))
    const recorder = new DiagnosticsRecorder(':memory:')
    try {
      const dreaming = { namespace: 'proj:a', stage: 'dreamingStep' as const }
      recorder.record(dreaming, { modelCalls: 1, inputTokens: 100, outputTokens: 20, cacheWriteTokens: 10, cacheReadTokens: 1000, totalTokens: 1130 })
      recorder.record(dreaming, { modelCalls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 30 })
      const expected = { day: formatLocalDay(Date.now()), reportedTokens: 260, rawReportedTokens: 1160, cacheReadTokens: 1000, cacheReadWeight: 0.1, effectiveTokens: 260, calls: 2 }
      expect(recorder.todayStageUsage('dreamingStep')).toMatchObject(expected)
      recorder.flush()
      expect(recorder.todayStageUsage('dreamingStep')).toMatchObject(expected)
      expect(recorder.todayStageUsage('dreamingStep', { now: new Date(2026, 11, 9, 0, 1).getTime() }).effectiveTokens).toBe(0)
      expect(recorder.todayStageUsage('dreamingStep', { now: new Date(2026, 11, 8, 0, 1).getTime() }).effectiveTokens).toBe(260)
    } finally { recorder.close(); vi.useRealTimers() }
  })
  it('passes chunks unchanged and counts cache and reasoning without double billing', async () => {
    const recorder = new DiagnosticsRecorder(':memory:')
    const chunks: StreamChunk[] = [
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5, reasoningTokens: 12, totalTokens: 65 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    try {
      expect(await consume(observeModelStream(recorder, scope, route, async function* () { yield* chunks }))).toEqual(chunks)
      expect(recorder.snapshot(scope.namespace).totals).toMatchObject({ modelCalls: 1, usageCalls: 1, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, totalTokens: 65, reasoningTokens: 12 })
      expect(recorder.snapshot('test:other').totals).toEqual({})
    } finally { recorder.close() }
  })

  it('records absent usage as missing and preserves thrown errors and cancellations', async () => {
    const recorder = new DiagnosticsRecorder(':memory:')
    const error = new Error('timeout token=private-secret https://private.example/query?q=private')
    try {
      await expect(consume(observeModelStream(recorder, scope, route, async function* () { throw error }))).rejects.toBe(error)
      const result = recorder.snapshot(scope.namespace)
      expect(result.totals).toMatchObject({ modelCalls: 1, modelFailed: 1, missingUsageCalls: 1 })
      expect(result.totals.totalTokens).toBeUndefined()
      expect(result.records[0]?.category).toBe('timeout')
      expect(JSON.stringify(result)).not.toContain('private-secret')
      const id = result.records[0]!.id
      const detail = recorder.snapshot(scope.namespace, { id, details: true })
      expect(detail.records[0]).toHaveProperty('detail')
      expect(JSON.stringify(detail)).not.toMatch(/private-secret|private\.example/)
      expect(recorder.snapshot('test:other', { id, details: true }).records).toEqual([])
      const stream = observeModelStream(recorder, scope, route, async function* () {
        yield { type: 'text-delta', index: 0, text: 'ephemeral source text' } as StreamChunk
      })[Symbol.asyncIterator]()
      await stream.next(); await stream.return?.(undefined)
      expect(recorder.snapshot(scope.namespace).totals.modelCancelled).toBe(1)
    } finally { recorder.close() }
  })

  it('batches writes, persists across restart, and keeps aggregate counts after pruning raw records', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-diagnostics-'))
    const filename = join(directory, 'memory.db')
    let recorder = new DiagnosticsRecorder(filename)
    try {
      const db = new DatabaseSync(filename)
      db.exec('CREATE TABLE existing_user_data (value TEXT); INSERT INTO existing_user_data VALUES (\'preserve\')')
      recorder.record(scope, { modelCalls: 1 }, { error: 'timeout' })
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='stratagate_dsh_diagnostic_records'").get()).toBeUndefined()
      recorder.close(); recorder = new DiagnosticsRecorder(filename)
      expect(recorder.snapshot(scope.namespace).totals.modelCalls).toBe(1)
      for (let batch = 0; batch < 9; batch++) {
        for (let i = 0; i < 250; i++) recorder.record(scope, { modelCalls: 1 }, { error: 'timeout' })
        recorder.flush()
      }
      const result = recorder.snapshot(scope.namespace)
      expect(result.totals.modelCalls).toBe(2251)
      expect(result.totalRecords).toBe(2000)
      expect(result.records).toHaveLength(20)
      expect(result.nextOffset).toBe(20)
      expect(db.prepare('SELECT value FROM existing_user_data').get()).toEqual({ value: 'preserve' })
      db.close()
    } finally { recorder.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it.each(['throw', 'finish'])('counts %s aborts as cancellations and preserves usage', async (ending) => {
    const recorder = new DiagnosticsRecorder(':memory:')
    const abort = new DOMException('The operation was stopped by the user', 'AbortError')
    try {
      const stream = consume(observeModelStream(recorder, scope, route, async function* () {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
        if (ending === 'throw') throw abort
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: abort.message } } } as StreamChunk
      }))
      if (ending === 'throw') await expect(stream).rejects.toBe(abort)
      else await stream
      const result = recorder.snapshot(scope.namespace)
      expect(result.totals).toMatchObject({ modelCalls: 1, modelFailed: 0, modelCancelled: 1, totalTokens: 12 })
      expect(result.records[0]?.category).toBe('cancelled')
    } finally { recorder.close() }
  })

  it.each([undefined, {}])('passes through aborted finish with incomplete failure %j', async (failure) => {
    const recorder = new DiagnosticsRecorder(':memory:')
    const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
    const finish = { type: 'finish', reason: { kind: 'aborted', ...(failure ? { failure } : {}) } } as StreamChunk
    try {
      expect(await consume(observeModelStream(recorder, scope, route, async function* () {
        yield usage
        yield finish
      }))).toEqual([usage, finish])
      const result = recorder.snapshot(scope.namespace)
      expect(result.totals).toMatchObject({ modelCalls: 1, modelFailed: 0, modelCancelled: 1, totalTokens: 12 })
      expect(result.records[0]?.category).toBe('cancelled')
    } finally { recorder.close() }
  })

  it('does not throw or wait on a locked database and reports incomplete collection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-diagnostics-lock-'))
    const filename = join(directory, 'memory.db')
    const recorder = new DiagnosticsRecorder(filename)
    const locker = new DatabaseSync(filename)
    try {
      recorder.record(scope, { tasks: 1 }); recorder.flush()
      locker.exec('BEGIN IMMEDIATE')
      recorder.record(scope, { tasks: 1 })
      expect(() => recorder.flush()).not.toThrow()
      const snapshot = recorder.snapshot(scope.namespace)
      expect(snapshot.coverage.pendingRecords).toBe(1)
      expect(snapshot.coverage.writeFailures).toBeGreaterThan(0)
      locker.exec('ROLLBACK')
      expect(recorder.snapshot(scope.namespace).totals.tasks).toBe(2)
    } finally { locker.close(); recorder.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('bounds collection pressure and redacts credentials before persistence', () => {
    const recorder = new DiagnosticsRecorder(':memory:')
    try {
      for (let i = 0; i < 300; i++) recorder.record(scope, { errors: 1 })
      expect(recorder.snapshot(scope.namespace).coverage.droppedRecords).toBe(44)
      const text = diagnosticText('Authorization: Bearer abcdefghijklmnop api_key="private secret" sk-private123456789 C:\\Users\\private\\file.txt user@example.com')
      expect(text).not.toMatch(/abcdefghijklmnop|private secret|private123|Users|user@example/)
      expect(diagnosticText(new Error('invalid JSON\nRaw response preview (first 500 chars):\nprivate memory text'))).toBe('invalid JSON')
    } finally { recorder.close() }
  })

  it('marks corrupt rollups as incomplete while leaving feedback diagnostics readable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-diagnostics-corrupt-'))
    const filename = join(directory, 'memory.db')
    const recorder = new DiagnosticsRecorder(filename)
    try {
      recorder.record(scope, { modelCalls: 1, totalTokens: 20, totalTokenCalls: 1 }); recorder.flush()
      const db = new DatabaseSync(filename)
      db.exec("UPDATE stratagate_dsh_diagnostic_daily SET counters_json='invalid'")
      const result = recorder.snapshot(scope.namespace)
      expect(result.coverage.corruptRollups).toBe(1)
      expect(result.observedBackgroundTokenShare).toBeNull()
      expect(result.totals).toEqual({})
      const id = (db.prepare('SELECT id FROM stratagate_dsh_diagnostic_records LIMIT 1').get() as { id: string }).id
      db.prepare("UPDATE stratagate_dsh_diagnostic_records SET record_json='null' WHERE id=?").run(id)
      const corruptedRecord = recorder.snapshot(scope.namespace, { id, details: true })
      expect(corruptedRecord.coverage.corruptRecords).toBe(1)
      expect(corruptedRecord.records).toEqual([])
      db.close()
    } finally { recorder.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('records estimated usage fallback on failed or missing-usage calls and exposes real-time todayStageUsage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-diagnostics-estimate-'))
    const filename = join(directory, 'memory.db')
    const recorder = new DiagnosticsRecorder(filename)
    try {
      const failScope = { namespace: 'proj:a', stage: 'dailyLetter' as const, estimatedInputTokens: 3200 }
      for await (const _chunk of observeModelStream(recorder, failScope, route, async function* () {
        yield { type: 'text-delta', index: 0, text: '这是一段在超限截断前已经生成的来信草稿内容。' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      })) { /* consume stream */ }
      const snap = recorder.snapshot('proj:a')
      expect(snap.stages.dailyLetter).toMatchObject({
        modelCalls: 1,
        modelFailed: 1,
        missingUsageCalls: 1,
        estimatedUsageCalls: 1,
        estimatedInputTokens: 3200,
      })
      expect(snap.stages.dailyLetter!.estimatedOutputTokens).toBeGreaterThan(0)
      expect(snap.stages.dailyLetter!.estimatedTotalTokens).toBeGreaterThan(3200)
      expect(snap.stages.dailyLetter!.totalTokens).toBeUndefined()

      // Mix flushed reported usage and unflushed pending estimated usage in todayStageUsage().
      recorder.record({ namespace: 'proj:a', stage: 'dreamingStep' }, { modelCalls: 1, totalTokens: 100_000, totalTokenCalls: 1 })
      recorder.flush()
      recorder.record({ namespace: 'proj:b', stage: 'dreamingStep' }, { modelCalls: 1, missingUsageCalls: 1, estimatedTotalTokens: 25_000, estimatedUsageCalls: 1 })
      const usage = recorder.todayStageUsage('dreamingStep')
      expect(usage.reportedTokens).toBe(100_000)
      expect(usage.estimatedTokens).toBe(25_000)
      expect(usage.effectiveTokens).toBe(125_000)
      expect(usage.calls).toBe(2)
    } finally {
      recorder.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
