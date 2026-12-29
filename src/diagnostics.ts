import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { estimateTokens, ExtractionPausedError } from '@diqier/stratagate'

const DAY = 86_400_000
export const DREAMING_CACHE_READ_WEIGHT = 0.1
export function formatLocalDay(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
const VERSION = (() => { try { return String(createRequire(import.meta.url)('../package.json').version) } catch { return 'unknown' } })()
export const DIAGNOSTIC_STAGES = ['summarizer', 'extractor', 'projector', 'graphProjector', 'topicProjector', 'externalMemoryExtractor', 'externalMemoryDecider', 'profileMaintenance', 'dreamingStep', 'dailyLetter', 'eventDuplicateDecider', 'chat', 'ingestion', 'autoContext', 'directory', 'tools', 'frontend', 'retrieval', 'embedding'] as const
export type DiagnosticStage = typeof DIAGNOSTIC_STAGES[number]
type Counters = Record<string, number>
const legacyWeighted = (counters: Counters): number => {
  const reported = counters.totalTokens ?? ((counters.inputTokens ?? 0) + (counters.outputTokens ?? 0))
  const discountable = Math.min(reported, counters.cacheReadTokens ?? 0)
  return reported - discountable + Math.round(discountable * DREAMING_CACHE_READ_WEIGHT)
}
export interface DiagnosticScope {
  namespace: string
  stage: DiagnosticStage
  taskId?: string
  calls?: number
  memoryInputEstimate?: number
  estimatedInputTokens?: number
}

export interface StageDailyUsage {
  day: string
  cacheReadTokens: number
  cacheReadWeight: number
  rawReportedTokens: number
  timeZone: string
  reportedTokens: number
  estimatedTokens: number
  effectiveTokens: number
  calls: number
}
interface Observation {
  id: string; at: string; namespace: string; stage: DiagnosticStage; model: string; version: string
  counters: Counters; category?: string; detail?: string; taskId?: string
}

const DOCUMENT_WORDS = new Set('budget limit count usage cost window estimate overhead soft hard cap target max min total size per of for in is to and or auth authentication concept info setup mode check rule rules profile settings guide overview structure'.split(' '))

export function redactCredentials(value: string): string {
  return value
    .replace(/\b(?:sk[-_]|gh[opasu]_|github_pat_)[A-Za-z0-9_-]{8,}\b/g, '[credential]')
    .replace(/(["']?\b(?:api[_-]?key|token|password|passwd|secret|authorization|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*)(["'])([\s\S]*?)\2/gi, '$1[credential]')
    .replace(/\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+[^\s,;}"']+/gi, '[credential]')
    .replace(/\bbearer\s+[^\s,;}"']+/gi, '[credential]')
    .replace(/\b(?:basic|token)\s+([^\s,;}"']+)/gi, (match, token: string) => /^[\x21-\x7e]+$/.test(token) && !DOCUMENT_WORDS.has(token.replace(/[.:)\]]+$/, '').toLowerCase()) ? '[credential]' : match)
    .replace(/\b(?:api[_-]?key|token|password|passwd|secret|authorization)\s*[:=]\s*[^\s,;}]+/gi, '[credential]')
}

/** Shared minimal credential detector, also used before daily-note persistence. */
export function containsCredentials(value: string): boolean {
  return /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i.test(value) || redactCredentials(value) !== value
}

/** Redact before persistence as well as before rendering. Reports default to categories. */
export function diagnosticText(value: unknown, limit = 1500): string {
  return redactCredentials(String(value instanceof Error ? value.message : value ?? '').slice(0, 8000)
    .split(/\nRaw response(?: preview| \(full\))?/i)[0]!)
    .replace(/https?:\/\/[^\s<>"']+/gi, '[url]')
    .replace(/[A-Z]:[\\/][^\s"'<>]+/gi, '[path]')
    .replace(/(?<![\w:])\/(?:[^/\s"'<>]+\/)+[^\s"'<>]+/g, '[path]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && ((error as { name?: unknown }).name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR')
}

export function diagnosticCategory(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error ?? '')
  if (error instanceof ExtractionPausedError || /Event extraction shared (?:call\/time|token) budget exhausted/i.test(text)) return 'budget-paused'
  if (isAbortError(error)) return 'cancelled'
  if (/timeout|timed out|超时/i.test(text)) return 'timeout'
  if (/429|rate.?limit/i.test(text)) return 'rate-limit'
  if (/401|403|unauthori|forbidden|credential/i.test(text)) return 'authentication'
  if (/token.*limit|truncat|max-tokens|context.*(window|length|limit)/i.test(text)) return 'token-limit'
  if (/json|schema|invalid|validation/i.test(text)) return 'validation'
  if (/sqlite|database|storage|EACCES|ENOSPC|write failed/i.test(text)) return 'storage'
  if (/abort|cancel/i.test(text)) return 'cancelled'
  if (/network|fetch|ECONN|ENOTFOUND/i.test(text)) return 'network'
  return 'internal'
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS stratagate_dsh_diagnostic_records (
 id TEXT PRIMARY KEY, at TEXT NOT NULL, namespace TEXT NOT NULL, record_json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS stratagate_dsh_diagnostic_scope ON stratagate_dsh_diagnostic_records(namespace, at);
CREATE TABLE IF NOT EXISTS stratagate_dsh_diagnostic_daily (
 namespace TEXT NOT NULL, day TEXT NOT NULL, stage TEXT NOT NULL, model TEXT NOT NULL,
 version TEXT NOT NULL, counters_json TEXT NOT NULL,
 PRIMARY KEY(namespace, day, stage, model, version)
) STRICT;
CREATE TABLE IF NOT EXISTS stratagate_dsh_diagnostic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`

/** Bounded local operational data, separate from semantic memories and snapshot saves. */
export class DiagnosticsRecorder {
  private database: DatabaseSync | undefined
  private pending: Observation[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private dropped = 0
  private writeFailures = 0
  private readonly startedAt = new Date().toISOString()
  constructor(private readonly filename: string) {}

  record(scope: DiagnosticScope, counters: Counters, options: { model?: string; error?: unknown } = {}): void {
    if (this.closed) return
    const bounded = Object.fromEntries(Object.entries(counters).filter(([, n]) => Number.isFinite(n) && n >= 0))
    const raw = bounded.totalTokens ?? ((bounded.inputTokens ?? 0) + (bounded.outputTokens ?? 0) + (bounded.cacheReadTokens ?? 0) + (bounded.cacheWriteTokens ?? 0))
    bounded.dreamingRawReportedTokens = raw
    bounded.dreamingReportedTokens = bounded.inputTokens !== undefined && bounded.outputTokens !== undefined && bounded.cacheReadTokens !== undefined
      ? bounded.inputTokens + bounded.outputTokens + (bounded.cacheWriteTokens ?? 0) + Math.round(bounded.cacheReadTokens * DREAMING_CACHE_READ_WEIGHT)
      : bounded.totalTokens ?? ((bounded.inputTokens ?? 0) + (bounded.outputTokens ?? 0))
    this.pending.push({ id: `diag_${randomUUID()}`, at: new Date().toISOString(), namespace: scope.namespace,
      stage: scope.stage, model: diagnosticText(options.model ?? '', 160), version: VERSION,
      counters: bounded, ...(scope.taskId ? { taskId: scope.taskId } : {}),
      ...(options.error !== undefined ? { category: diagnosticCategory(options.error), detail: diagnosticText(options.error) } : {}) })
    if (this.pending.length > 256) { this.pending.shift(); this.dropped++ }
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, 5000)
      this.timer.unref?.()
    }
  }

  private open(): DatabaseSync {
    if (this.database) return this.database
    const db = new DatabaseSync(this.filename)
    try {
      // Never wait for a contending writer on the user-facing path.
      db.exec('PRAGMA busy_timeout=0')
      db.exec(SCHEMA)
      db.prepare("INSERT OR IGNORE INTO stratagate_dsh_diagnostic_meta VALUES ('startedAt', ?)").run(this.startedAt)
      this.database = db
      return db
    } catch (error) { db.close(); throw error }
  }

  flush(): void {
    if (!this.pending.length) return
    try {
      const db = this.open()
      db.exec('BEGIN IMMEDIATE')
      try {
        const get = db.prepare('SELECT counters_json FROM stratagate_dsh_diagnostic_daily WHERE namespace=? AND day=? AND stage=? AND model=? AND version=?')
        const put = db.prepare('INSERT OR REPLACE INTO stratagate_dsh_diagnostic_daily VALUES (?, ?, ?, ?, ?, ?)')
        const insert = db.prepare('INSERT INTO stratagate_dsh_diagnostic_records VALUES (?, ?, ?, ?)')
        for (const item of this.pending) {
          const keys = [item.namespace, formatLocalDay(Date.parse(item.at)), item.stage, item.model, item.version]
          const row = get.get(...keys) as { counters_json: string } | undefined
          const counters = row ? JSON.parse(row.counters_json) as Counters : {}
          if (row && counters.dreamingReportedTokens === undefined) {
            const legacy = counters.totalTokens ?? ((counters.inputTokens ?? 0) + (counters.outputTokens ?? 0))
            counters.dreamingReportedTokens = legacyWeighted(counters)
            counters.dreamingRawReportedTokens = legacy
          }
          for (const [key, value] of Object.entries(item.counters)) counters[key] = (counters[key] ?? 0) + value
          put.run(...keys, JSON.stringify(counters))
          insert.run(item.id, item.at, item.namespace, JSON.stringify(item))
        }
        db.prepare('DELETE FROM stratagate_dsh_diagnostic_records WHERE at < ? OR id NOT IN (SELECT id FROM stratagate_dsh_diagnostic_records ORDER BY at DESC, id DESC LIMIT 2000)').run(new Date(Date.now() - 7 * DAY).toISOString())
        db.prepare('DELETE FROM stratagate_dsh_diagnostic_daily WHERE day < ?').run(new Date(Date.now() - 90 * DAY).toISOString().slice(0, 10))
        db.exec('DELETE FROM stratagate_dsh_diagnostic_daily WHERE rowid NOT IN (SELECT rowid FROM stratagate_dsh_diagnostic_daily ORDER BY day DESC LIMIT 10000)')
        db.exec('COMMIT')
        this.pending = []
      } catch (error) { try { db.exec('ROLLBACK') } catch { /* preserve original error */ } throw error }
    } catch { this.writeFailures++ /* Collection must never fail a chat or memory task. */ }
  }

  snapshot(namespace: string, options: { id?: string; offset?: number; details?: boolean } = {}) {
    this.flush()
    const today = formatLocalDay(Date.now())
    // Seven local calendar days, including today.
    const since = new Date(Date.parse(today) - 6 * DAY).toISOString().slice(0, 10)
    const totals: Counters = {}
    const stages: Record<string, Counters> = {}
    let startedAt = this.startedAt
    let available = false
    let rows: Array<{ day: string; stage: string; model: string; version: string; counters_json: string }> = []
    let records: Observation[] = []
    let totalRecords = 0
    let corruptRollups = 0
    let corruptRecords = 0
    let scannedRecords = 0
    const offset = Math.max(0, Math.min(2000, Math.floor(options.offset ?? 0)))
    const readCounters = (text: string): Counters => {
      try {
        const value: unknown = JSON.parse(text)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid counters')
        const entries = Object.entries(value)
        if (entries.some(([, n]) => typeof n !== 'number' || !Number.isFinite(n) || n < 0)) throw new Error('Invalid counter value')
        return Object.fromEntries(entries) as Counters
      } catch { corruptRollups++; return {} }
    }
    try {
      const db = this.open()
      available = true
      startedAt = (db.prepare("SELECT value FROM stratagate_dsh_diagnostic_meta WHERE key='startedAt'").get() as { value: string }).value
      rows = db.prepare('SELECT day, stage, model, version, counters_json FROM stratagate_dsh_diagnostic_daily WHERE namespace=? AND day>=? ORDER BY day, stage, model, version LIMIT 2001').all(namespace, since) as typeof rows
      const where = options.id ? 'namespace=? AND id=?' : "namespace=? AND at>=? AND json_extract(record_json, '$.category') IS NOT NULL"
      const values = options.id ? [namespace, options.id] : [namespace, since]
      totalRecords = Number((db.prepare(`SELECT count(*) AS count FROM stratagate_dsh_diagnostic_records WHERE ${where}`).get(...values) as { count: number }).count)
      const raw = db.prepare(`SELECT record_json FROM stratagate_dsh_diagnostic_records WHERE ${where} ORDER BY at DESC, id DESC LIMIT 20 OFFSET ?`).all(...values, offset) as Array<{ record_json: string }>
      scannedRecords = raw.length
      for (const row of raw) {
        try {
          const item = JSON.parse(row.record_json) as Observation | null
          if (!item || item.namespace !== namespace || !DIAGNOSTIC_STAGES.includes(item.stage)
            || ['id', 'at', 'model', 'version'].some(key => typeof item[key as keyof Observation] !== 'string')
            || !item.counters || typeof item.counters !== 'object' || Array.isArray(item.counters)
            || Object.values(item.counters).some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0)) throw new Error('Invalid diagnostic record')
          records.push({ id: item.id, at: item.at, namespace, stage: item.stage, model: diagnosticText(item.model, 160), version: item.version,
            counters: item.counters, ...(typeof item.taskId === 'string' ? { taskId: item.taskId } : {}),
            ...(typeof item.category === 'string' ? { category: diagnosticText(item.category, 80) } : {}),
            ...(typeof item.detail === 'string' ? { detail: diagnosticText(item.detail) } : {}) })
        } catch { corruptRecords++ }
      }
    } catch { available = false }
    const parsedRows = rows.slice(0, 2000).map(row => ({ ...row, counters: readCounters(row.counters_json) }))
    for (const row of parsedRows) {
      const counters = row.counters
      const stage = stages[row.stage] ??= {}
      for (const [key, value] of Object.entries(counters)) {
        totals[key] = (totals[key] ?? 0) + value
        stage[key] = (stage[key] ?? 0) + value
      }
    }
    const routes = new Map<string, { stage: string; model: string; version: string; counters: Counters }>()
    for (const row of parsedRows) {
      const key = JSON.stringify([row.stage, row.model, row.version])
      const route = routes.get(key) ?? { stage: row.stage, model: row.model, version: row.version, counters: {} }
      for (const [name, n] of Object.entries(row.counters)) route.counters[name] = (route.counters[name] ?? 0) + n
      routes.set(key, route)
    }
    const rates = Object.fromEntries(Object.entries(stages).map(([stage, counts]) => [stage, {
      sampledOperations: counts.operations ?? 0,
      operationFailureRate: counts.operations ? (counts.operationsFailed ?? 0) / counts.operations : null,
      firstAttemptSuccessRate: counts.operations ? (counts.firstAttemptSucceeded ?? 0) / counts.operations : null,
      recoveredOperationRate: counts.operations ? (counts.operationsRecovered ?? 0) / counts.operations : null,
      meanOperationMs: counts.operations ? (counts.operationMs ?? 0) / counts.operations : null,
      meanModelMs: counts.modelCalls ? (counts.modelMs ?? 0) / counts.modelCalls : null,
    }]))
    const toolUsage: Record<string, { calls: number; failures: number }> = {}
    for (const [key, value] of Object.entries(stages.tools ?? {})) {
      if (key.startsWith('toolCall:')) {
        const name = key.slice('toolCall:'.length)
        if (!name) continue
        const entry = (toolUsage[name] ??= { calls: 0, failures: 0 })
        entry.calls += value
      } else if (key.startsWith('toolFailure:')) {
        const name = key.slice('toolFailure:'.length)
        if (!name) continue
        const entry = (toolUsage[name] ??= { calls: 0, failures: 0 })
        entry.failures += value
      }
    }
    const chatTokens = stages.chat?.totalTokens ?? 0
    const backgroundTokens = (totals.totalTokens ?? 0) - chatTokens
    const totalsComplete = available && !corruptRollups && !this.dropped && totals.modelCalls && totals.totalTokenCalls === totals.modelCalls && !this.pending.length && rows.length <= 2000
    return { schemaVersion: 1, generatedAt: new Date().toISOString(), since, through: today, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local', startedAt,
      coverage: { available, corruptRollups, corruptRecords, processStartedAt: this.startedAt, pendingRecords: this.pending.length, droppedRecords: this.dropped, writeFailures: this.writeFailures,
        rollupTruncated: rows.length > 2000, historicalBackfill: false, rawRetentionDays: 7, rollupRetentionDays: 90,
        totalChatCostRatio: null, netSavings: null,
        note: '统计从采集启用后开始；Token 为适配器报告值，缺失另计；memoryInputEstimate 仅估算常驻规则、工具定义、画像和自动上下文，尚未完整归因历史工具结果及分层对话。净收益与费用占比待测。主聊天覆盖已观测请求，无法证明账单完整。' },
      totals, stages, rates, toolUsage,
      observedBackgroundTokenShare: totalsComplete && totals.totalTokens ? backgroundTokens / totals.totalTokens : null,
      definitions: 'operations=一次记忆模型操作（含内部重试）；modelCalls=流式请求尝试；pipeline=现存持久任务状态。后台Token占比仅针对当前空间已观测请求，常驻输入估算单列，费用与净收益未测。',
      routes: [...routes.values()].slice(0, 40), omittedRoutes: Math.max(0, routes.size - 40),
      totalRecords, nextOffset: offset + scannedRecords < totalRecords ? offset + scannedRecords : null,
      records: records.map(({ namespace: _namespace, detail, ...record }) => ({ ...record, ...(options.details && detail ? { detail } : {}) })),
    }
  }

  recentDreamingBudgetHitDays(windowDays = 7, now = Date.now(), budget = 0): string[] {
    const days: string[] = []
    for (let offset = 0; offset < windowDays; offset++) {
      const date = new Date(now)
      date.setDate(date.getDate() - offset)
      const day = formatLocalDay(date.getTime())
      let stops = this.pending.filter(item => item.stage === 'dreamingStep' && formatLocalDay(Date.parse(item.at)) === day)
        .reduce((sum, item) => sum + (item.counters.dreamingBudgetStops ?? 0), 0)
      try {
        const rows = this.open().prepare('SELECT counters_json FROM stratagate_dsh_diagnostic_daily WHERE day=? AND stage=?').all(day, 'dreamingStep') as Array<{ counters_json: string }>
        for (const row of rows) { try { stops += Number((JSON.parse(row.counters_json) as Counters).dreamingBudgetStops ?? 0) } catch { /* Ignore corrupt rows. */ } }
      } catch { /* Best effort. */ }
      if (stops > 0 || (budget > 0 && this.todayStageUsage('dreamingStep', { now: date.getTime() }).effectiveTokens >= budget)) days.push(day)
    }
    return days
  }

  recentStageIncidents(namespace: string, stage: DiagnosticStage, limit = 10) {
    const since = new Date(Date.now() - 7 * DAY).toISOString()
    const records = [...this.pending]
    try {
      const rows = this.open().prepare('SELECT record_json FROM stratagate_dsh_diagnostic_records WHERE namespace=? AND at>=? ORDER BY at DESC LIMIT 2000').all(namespace, since) as Array<{ record_json: string }>
      for (const row of rows) { try { records.push(JSON.parse(row.record_json) as Observation) } catch { /* Ignore corrupt rows. */ } }
    } catch { /* Best effort. */ }
    return records.filter(item => item.namespace === namespace && item.stage === stage && item.at >= since && (item.category || item.detail))
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .filter((item, index, all) => all.findIndex(candidate => candidate.id === item.id) === index)
      .slice(0, Math.max(0, limit)).map(item => ({ id: item.id, at: item.at, category: diagnosticText(item.category ?? '', 80), summary: diagnosticText(item.detail ?? ''), taskId: item.taskId }))
  }

  todayStageUsage(stage: DiagnosticStage, options: { namespace?: string; now?: number } = {}): StageDailyUsage {
    const day = formatLocalDay(options.now ?? Date.now())
    let reportedTokens = 0
    let rawReportedTokens = 0
    let cacheReadTokens = 0
    let estimatedTokens = 0
    let calls = 0
    const accumulate = (counters: Counters): void => {
      const reported = counters.totalTokens !== undefined
        ? counters.totalTokens
        : (counters.inputTokens ?? 0) + (counters.outputTokens ?? 0)
      reportedTokens += counters.dreamingReportedTokens ?? legacyWeighted(counters)
      rawReportedTokens += counters.dreamingRawReportedTokens ?? reported
      cacheReadTokens += counters.cacheReadTokens ?? 0
      estimatedTokens += counters.estimatedTotalTokens ?? 0
      calls += counters.modelCalls ?? 0
    }
    try {
      const db = this.open()
      const rows = options.namespace
        ? db.prepare('SELECT counters_json FROM stratagate_dsh_diagnostic_daily WHERE day = ? AND stage = ? AND namespace = ?')
            .all(day, stage, options.namespace) as Array<{ counters_json: string }>
        : db.prepare('SELECT counters_json FROM stratagate_dsh_diagnostic_daily WHERE day = ? AND stage = ?')
            .all(day, stage) as Array<{ counters_json: string }>
      for (const row of rows) {
        try {
          const parsed: unknown = JSON.parse(row.counters_json)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) accumulate(parsed as Counters)
        } catch { /* Ignore corrupt rollup rows. */ }
      }
    } catch { /* Best effort when diagnostics storage is unavailable. */ }
    for (const item of this.pending) {
      if (item.stage !== stage || formatLocalDay(Date.parse(item.at)) !== day) continue
      if (options.namespace && item.namespace !== options.namespace) continue
      accumulate(item.counters)
    }
    return {
      day,
      cacheReadTokens,
      cacheReadWeight: DREAMING_CACHE_READ_WEIGHT,
      rawReportedTokens,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
      reportedTokens,
      estimatedTokens,
      effectiveTokens: reportedTokens + estimatedTokens,
      calls,
    }
  }

  close(): void {
    if (this.closed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.flush()
    this.closed = true
    try { this.database?.close() } catch { /* Best effort during shutdown. */ }
    this.database = undefined
  }
}

/** Pass every chunk through unchanged; only final usage counters are retained. */
export async function* observeModelStream(recorder: DiagnosticsRecorder, scope: DiagnosticScope,
  options: Pick<GenerateOptions, 'provider' | 'model'>, next: () => AsyncIterable<StreamChunk>,
  abandonSignal?: AbortSignal): AsyncIterable<StreamChunk> {
  const start = Date.now()
  let usage: TokenUsage | undefined
  let finished = false
  let failure: unknown
  let cancelled = false
  let recorded = false
  let streamedOutput = ''
  let overflowOutputChars = 0
  scope.calls = (scope.calls ?? 0) + 1
  const recordOnce = () => {
    if (recorded) return
    recorded = true
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
    const known = usage && valid(usage.inputTokens) && valid(usage.outputTokens)
    const counters: Counters = { modelCalls: 1, modelFailed: failure !== undefined && !cancelled ? 1 : 0,
      modelCancelled: cancelled || !finished && failure === undefined ? 1 : 0,
      modelMs: Date.now() - start, usageCalls: known ? 1 : 0, missingUsageCalls: known ? 0 : 1 }
    if (scope.stage === 'chat' && scope.memoryInputEstimate !== undefined) {
      counters.memoryInputEstimate = scope.memoryInputEstimate
      counters.memoryInputEstimateCalls = 1
    }
    if (known && usage) {
      // DSH input/cache fields are disjoint; reasoning is a subset of output.
      counters.inputTokens = usage.inputTokens
      counters.outputTokens = usage.outputTokens
      if (valid(usage.cacheReadTokens)) { counters.cacheReadTokens = usage.cacheReadTokens; counters.cacheReadKnownCalls = 1 }
      if (valid(usage.cacheWriteTokens)) { counters.cacheWriteTokens = usage.cacheWriteTokens; counters.cacheWriteKnownCalls = 1 }
      if (valid(usage.reasoningTokens)) counters.reasoningTokens = usage.reasoningTokens
      if (valid(usage.totalTokens) || valid(usage.cacheReadTokens) && valid(usage.cacheWriteTokens)) {
        counters.totalTokens = valid(usage.totalTokens) ? usage.totalTokens
          : counters.inputTokens! + counters.outputTokens! + counters.cacheReadTokens! + counters.cacheWriteTokens!
        counters.totalTokenCalls = 1
      }
    } else {
      const streamedOutputTokens = (streamedOutput ? estimateTokens(streamedOutput) : 0) + Math.ceil(overflowOutputChars / 2)
      const estimatedInput = usage && valid(usage.inputTokens)
        ? usage.inputTokens
        : valid(scope.estimatedInputTokens) ? scope.estimatedInputTokens : 0
      const estimatedOutput = usage && valid(usage.outputTokens)
        ? usage.outputTokens
        : streamedOutputTokens
      const estimatedTotal = usage && valid(usage.totalTokens)
        ? usage.totalTokens
        : estimatedInput + estimatedOutput
      if (estimatedTotal > 0 || valid(scope.estimatedInputTokens) || streamedOutputTokens > 0) {
        counters.estimatedInputTokens = estimatedInput
        counters.estimatedOutputTokens = estimatedOutput
        counters.estimatedTotalTokens = estimatedTotal
        counters.estimatedUsageCalls = 1
      }
    }
    recorder.record(scope, counters, { model: `${options.provider}/${options.model}`, ...(failure !== undefined ? { error: failure } : {}) })
  }
  const onAbandon = () => {
    if (recorded || finished) return
    const reason = abandonSignal?.reason
    failure = reason !== undefined ? reason : Object.assign(new Error('aborted'), { name: 'AbortError' })
    cancelled = isAbortError(failure) || failure instanceof ExtractionPausedError
    recordOnce()
  }
  abandonSignal?.addEventListener('abort', onAbandon, { once: true })
  try {
    for await (const chunk of next()) {
      if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
        const delta = chunk.type === 'tool-call-delta' ? chunk.argumentsDelta ?? '' : chunk.text
        if (delta) {
          if (streamedOutput.length < 400_000) streamedOutput += delta
          else overflowOutputChars += delta.length
        }
      }
      if (chunk.type === 'finish') {
        finished = true
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          cancelled = chunk.reason.kind === 'aborted'
          failure = cancelled ? Object.assign(new Error(chunk.reason.failure?.message ?? 'aborted'), { name: 'AbortError' }) : chunk.reason.failure.message
        } else if (chunk.reason.kind === 'max-tokens') failure = 'max-tokens'
      }
      yield chunk
    }
  } catch (error) { failure = error; cancelled = isAbortError(error) || error instanceof ExtractionPausedError; throw error }
  finally {
    abandonSignal?.removeEventListener('abort', onAbandon)
    recordOnce()
  }
}
