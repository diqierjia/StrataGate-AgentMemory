import { describe, expect, it, vi } from 'vitest'
import { discoverDreaming, updateDreamingMemory } from '../packages/core/src/dreaming-v2.js'
import { StrataGate, DREAMING_IDLE_TIME } from '@diqier/stratagate'
import { dreamingPayload, dreamingTool } from '../src/dreaming.js'
import { computeWarehouseEvents } from '../src/topic-directory-md.js'
import { renderDreamingToolOutput } from '../src/dreaming-session.js'
import { diagnosticText, DiagnosticsRecorder } from '../src/diagnostics.js'
import { StrataGateRuntime } from '../src/runtime.js'

describe('Dreaming sprint observations', () => {
  it.each([25, 40])('settles only visible backlog when there are %i events', (count) => {
    const events = Array.from({ length: count }, (_, i) => ({ id: `event-${i}`, createdAt: new Date(2026, 0, i + 1).toISOString() }))
    const versions = Object.fromEntries(events.map(event => [`event:${event.id}`, event.id]))
    const run = { status: 'running', units: [{ eventIds: events.map(event => event.id) }], cursor: 0,
      discoveryVersions: { ...versions, 'note:today': 'v1' }, readVersions: {}, idleCalls: 0, idleModelSteps: 0 }
    const state = { dreamingWatermark: { 'block:prior': 'v0' } }
    const result = updateDreamingMemory(state as any, run as any, { kind: 'finish-unit' } as any, events as any)
    expect(result?.status).toBe('completed')
    const expected = events.slice(-25).map(event => `event:${event.id}`)
    expect(Object.keys(state.dreamingWatermark).filter(key => key.startsWith('event:')).sort()).toEqual(expected.sort())
    expect(state.dreamingWatermark).toMatchObject({ 'note:today': 'v1', 'block:prior': 'v0' })
    expect(run.discoveryVersions).toBeUndefined()
  })

  it('includes read old events when settling a large backlog', () => {
    const events = Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, createdAt: new Date(2026, 0, i + 1).toISOString() }))
    const run = { status: 'running', units: [{ eventIds: events.map(event => event.id) }], cursor: 0,
      discoveryVersions: Object.fromEntries(events.map(event => [`event:${event.id}`, event.id])), readVersions: { 'event:0': '0' } }
    const state = { dreamingWatermark: {} }
    updateDreamingMemory(state as any, run as any, { kind: 'finish-unit' } as any, events as any)
    expect(Object.keys(state.dreamingWatermark)).toHaveLength(26)
    expect(state.dreamingWatermark).toHaveProperty('event:0', '0')
  })

  it.each([25, 40])('keeps the real warehouse consistent with the %i-event preview', async count => {
    let tick = Date.parse('2026-12-01T00:00:00Z')
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', blockTurnSize: 1, disableElementProjection: true, now: () => new Date(tick) })
    try {
      await memory.appendTurn({ user: 'source', assistant: 'ok' })
      const block = memory.listBlocks()[0]!
      for (let i = 0; i < count; i++) {
        tick += 60_000
        await memory.addEvent({ title: `event ${i}`, summary: `summary ${i}`, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      }
      const run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      const payload = dreamingPayload(memory, run) as any
      const preview = payload.events.map((event: any) => event.id)
      expect(preview).toHaveLength(Math.min(count, 25))
      const finished = await memory.dreaming({ kind: 'finish-unit', id: run.id, owner: run.owner, epoch: run.epoch })
      expect(finished.status).toBe('completed')
      const state = memory.getMemoryTopicState()
      expect(preview.every((id: string) => state.dreamingWatermark?.[`event:${id}`])).toBe(true)
      const remaining = computeWarehouseEvents(memory.listAllEvents(), state)
      expect(remaining).toHaveLength(Math.max(0, count - 25))
      expect(remaining.every(event => !preview.includes(event.id))).toBe(true)
    } finally { await memory.close() }
  })

  it('terminates and archives a failed host run while retaining a redacted incident across a new start', async () => {
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', blockTurnSize: 1, disableElementProjection: true })
    const diagnostics = new DiagnosticsRecorder(':memory:')
    try {
      await memory.appendTurn({ user: 'source', assistant: 'ok' })
      let run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      run = await memory.dreaming({ kind: 'bind-session', id: run.id, owner: run.owner, epoch: run.epoch, sessionId: 'session' })
      const archiveSession = vi.fn(async () => {})
      const logger = { error: vi.fn(), warn: vi.fn() }
      const internal: any = {
        dreamingRuns: new Map(), dreamingControllers: new Map(), dreamingRunTriggers: new Map(), dreamingOwner: 'owner', closed: false,
        config: { database: ':memory:' }, diagnostics, logger,
        retryExternalImportWrite: async (_ns: string, fn: any) => fn(memory),
        dreamingRun: async () => memory.getMemoryTopicState().dreaming,
        dreamingAutoStopReason: () => null, wakeBackgroundWorker: () => {},
        dreamingHost: { run: async () => { throw new Error('provider failed /home/user/private https://example.test/a sk-abcdefghijklmnop\nRaw response secret') }, archiveSession },
      }
      internal.logDreaming = (StrataGateRuntime.prototype as any).logDreaming.bind(internal)
      internal.dreamingMutate = StrataGateRuntime.prototype.dreamingMutate.bind(internal)
      ;(StrataGateRuntime.prototype as any).startDreaming.call(internal, 'sprint', run)
      await internal.dreamingRuns.get('sprint')
      const stopped = memory.getMemoryTopicState().dreaming!
      expect(stopped).toMatchObject({ status: 'terminated', pauseReason: 'error' })
      expect(stopped.discoveryVersions).toBeUndefined()
      expect(archiveSession).toHaveBeenCalledWith('session')
      expect(logger.error).toHaveBeenCalledOnce()
      expect(stopped.reason).toContain('provider failed')
      for (const secret of ['/home/user/private', 'example.test', 'sk-abcdefghijklmnop', 'Raw response']) {
        expect(stopped.reason).not.toContain(secret)
        expect(logger.error.mock.calls[0]?.[0]).not.toContain(secret)
      }
      expect(diagnostics.todayStageUsage('dreamingStep').effectiveTokens).toBe(0)
      const next = await memory.startMemoryDreaming('owner', 'manual', {})
      expect(next?.id).not.toBe(run.id)
      expect(diagnostics.recentStageIncidents('sprint', 'dreamingStep')).toMatchObject([{ taskId: run.id, summary: stopped.reason }])
    } finally { diagnostics.close(); await memory.close() }
  })

  it('archives a bound session when the budget is already exhausted before the host starts', async () => {
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', blockTurnSize: 1, disableElementProjection: true })
    const diagnostics = new DiagnosticsRecorder(':memory:')
    try {
      await memory.appendTurn({ user: 'source', assistant: 'ok' })
      let run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      run = await memory.dreaming({ kind: 'bind-session', id: run.id, owner: run.owner, epoch: run.epoch, sessionId: 'session' })
      const archiveSession = vi.fn(async () => {})
      const hostRun = vi.fn(async () => {})
      const internal: any = {
        dreamingRuns: new Map(), dreamingControllers: new Map(), dreamingRunTriggers: new Map(), dreamingOwner: 'owner', closed: false,
        config: { database: ':memory:' }, diagnostics, retryExternalImportWrite: async (_ns: string, fn: any) => fn(memory),
        dreamingRun: async () => memory.getMemoryTopicState().dreaming, dreamingAutoStopReason: () => '今日 Dreaming 额度已用完',
        wakeBackgroundWorker: () => {}, dreamingHost: { run: hostRun, archiveSession },
      }
      internal.logDreaming = (StrataGateRuntime.prototype as any).logDreaming.bind(internal)
      internal.dreamingMutate = StrataGateRuntime.prototype.dreamingMutate.bind(internal)
      ;(StrataGateRuntime.prototype as any).startDreaming.call(internal, 'sprint', run)
      await internal.dreamingRuns.get('sprint')
      expect(memory.getMemoryTopicState().dreaming).toMatchObject({ status: 'terminated', pauseReason: 'budget' })
      expect(memory.getMemoryTopicState().dreaming?.discoveryVersions).toBeUndefined()
      expect(archiveSession).toHaveBeenCalledWith('session')
      expect(hostRun).not.toHaveBeenCalled()
    } finally { diagnostics.close(); await memory.close() }
  })

  it('advances explicit event versions and removes them from discovery', async () => {
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', blockTurnSize: 1, disableElementProjection: true })
    try {
      await memory.appendTurn({ user: 'source', assistant: 'ok' })
      const block = memory.listBlocks()[0]!
      const event = await memory.addEvent({ title: 'event', summary: 'summary', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      const run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      expect(run.discoveryVersions).toHaveProperty(`event:${event.id}`)
      expect(await memory.advanceDreamingWatermark({ id: run.id, owner: run.owner, epoch: run.epoch }, [event.id])).toEqual({ advanced: 1 })
      const state = memory.getMemoryTopicState()
      expect(state.dreamingWatermark).toHaveProperty(`event:${event.id}`)
      expect(state.dreaming?.discoveryVersions).not.toHaveProperty(`event:${event.id}`)
    } finally { await memory.close() }
  })

  it('pages the directory and reports remaining characters', async () => {
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', disableElementProjection: true })
    try {
      const run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      const content = '# Title\n' + 'x'.repeat(25_000) + '\n'
      const store = { ensureMigrated: async () => ({ exists: true, content, version: 'v', targetBudget: 1000, filePath: '', updatedAt: '' }) }
      const first = (await dreamingTool(memory, run, { tool: 'dreaming_read', args: { kind: 'directory' } }, undefined, { store, namespace: 'sprint' } as any)).result as any
      expect(first).toMatchObject({ content: content.slice(0, 10_000), totalCharacters: content.length, remainingCharacters: content.length - 10_000, nextOffset: 10_000 })
      const last = (await dreamingTool(memory, run, { tool: 'dreaming_read', args: { kind: 'directory', offset: 10_000, limit: 24_000 } }, undefined, { store, namespace: 'sprint' } as any)).result as any
      expect(last).toMatchObject({ content: content.slice(10_000), remainingCharacters: 0, nextOffset: null })
    } finally { await memory.close() }
  })

  it('exposes a 10k directory preview with the remaining length in the task', async () => {
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', disableElementProjection: true })
    try {
      const run = (await memory.startMemoryDreaming('owner', 'manual', {}))!
      const content = '# Title\n' + 'x'.repeat(25_000) + '\n'
      const internal: any = {
        dreamingRun: async () => run, dreamingMutate: async () => run,
        openAdminMemory: async () => ({ memory, owned: false }), refreshExternalImportMemory: async () => {}, visibleTopics: () => [],
        topicDirectoryMd: { ensureMigrated: async () => ({ exists: true, content, version: 'v', targetBudget: 1000, updatedAt: '' }) },
        ensureTopicDirectoryMigrated: async () => ({ exists: true, content, version: 'v', targetBudget: 1000, updatedAt: '' }),
        config: { dailyNotesTimeZone: 'Asia/Shanghai' },
      }
      const { payload } = await StrataGateRuntime.prototype.dreamingContext.call(internal, 'sprint', run.id) as any
      expect(payload.directoryMd).toMatchObject({ content: content.slice(0, 10_000), truncated: true, totalCharacters: content.length, remainingCharacters: content.length - 10_000, nextOffset: 10_000 })
    } finally { await memory.close() }
  })

  it('caps rendered tool output at 32k characters', () => {
    const value = { content: 'x'.repeat(40_000) }
    expect(renderDreamingToolOutput(value)).toEqual([{ type: 'text', text: JSON.stringify(value).slice(0, 32_000) }])
    expect((renderDreamingToolOutput(value)[0] as any).text).toHaveLength(32_000)
  })

  it.each([undefined, '2026-01-01T00:00:00Z'])('prioritizes the least recently processed workspace (%s)', async last => {
    const internal: any = {
      dreamingScope: 'memory', closed: false, dreamingRuns: new Map(), lastMainActivity: 0, lastDreamingIdleCheck: 0,
      dreamingSettings: () => ({ autoEnabled: true }), dreamingDailyUsage: () => ({ budgetExceeded: false }), knownSessions: new Map(),
      automaticDreamingNamespaces: async () => ['A', 'B'], adminTopicStateMeta: async (ns: string) => ({ lastAutoDreamingAt: ns === 'A' ? '2026-12-28T00:00:00Z' : last }),
      isWorkspaceAutoDreamingEnabled: () => true, dailyNotesEnabled: false, topicDirectoryMd: { read: async () => ({ exists: false }) },
      agentMemoryRetrievalWeight: 1, pendingAutomaticRecovery: new Map(), recoverFailedJobsForDreaming: async () => ({}),
      dreamingAutoStopReason: () => null, startDreaming: vi.fn(),
      retryExternalImportWrite: async (_ns: string, fn: any) => fn({ listAllEvents: () => [], listFailedJobDeferrals: () => ({}), listSummaryJobs: () => [], listExtractionJobs: () => [], listGraphProjectionJobs: () => [], canStartAutomaticMemoryDreaming: () => true, startMemoryDreaming: () => ({ id: 'run', epoch: 1 }), recordDreamingFailedJobRecovery: () => {} }),
      visibleEventsForDirectory: () => [],
    }
    await (StrataGateRuntime.prototype as any).checkAutomaticDreaming.call(internal, Date.now() + DREAMING_IDLE_TIME)
    expect(internal.startDreaming).toHaveBeenCalledWith('B', expect.objectContaining({ id: 'run' }))
  })

  it.each(['terminated', 'paused'] as const)('starts a fresh run after local midnight from budget %s', async previousStatus => {
    let now = new Date(2026, 11, 29, 23, 55)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    const memory = await StrataGate.open({ database: ':memory:', namespace: 'sprint', blockTurnSize: 1, disableElementProjection: true, now: () => now })
    const diagnostics = new DiagnosticsRecorder(':memory:')
    try {
      await memory.appendTurn({ user: 'source', assistant: 'ok' })
      const block = memory.listBlocks()[0]!
      for (let i = 0; i < 5; i++) await memory.addEvent({ title: `event ${i}`, summary: `summary ${i}`, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      let run = (await memory.startMemoryDreaming('owner', 'automatic', {}, true, { directoryNeedsInitOrReview: true }))!
      run = await memory.dreaming({ kind: 'bind-session', id: run.id, owner: run.owner, epoch: run.epoch, sessionId: 'old-session' })
      const claim = { id: run.id, owner: run.owner, epoch: run.epoch }
      run = await memory.dreaming(previousStatus === 'terminated'
        ? { kind: 'terminate', ...claim, pauseReason: 'budget', reason: '今日已达上限' }
        : { kind: 'suspend', ...claim, pauseReason: 'budget', reason: '今日已达上限' })
      if (previousStatus === 'terminated') expect(run.discoveryVersions).toBeUndefined()
      diagnostics.record({ namespace: 'sprint', stage: 'dreamingStep' }, { totalTokens: 100_000, totalTokenCalls: 1 })
      const archiveSession = vi.fn(async () => {})
      const internal: any = {
        dreamingScope: 'memory', closed: false, dreamingRuns: new Map(), lastMainActivity: 0, lastDreamingIdleCheck: 0,
        dreamingSettings: () => ({ autoEnabled: true, dailyTokenBudget: 100_000 }), diagnostics,
        dreamingDailyUsage: (amount: number, time: number) => StrataGateRuntime.prototype.dreamingDailyUsage.call(internal, amount, time),
        knownSessions: new Map(), automaticDreamingNamespaces: vi.fn(async () => ['sprint']),
        adminTopicStateMeta: async () => memory.getMemoryTopicState(), isWorkspaceAutoDreamingEnabled: () => true,
        dreamingHost: { archiveSession }, dailyNotesEnabled: false, topicDirectoryMd: { read: async () => ({ exists: false }) },
        agentMemoryRetrievalWeight: 1, pendingAutomaticRecovery: new Map(), recoverFailedJobsForDreaming: async () => ({}),
        dreamingAutoStopReason: () => null, startDreaming: vi.fn(), dreamingOwner: 'new-owner',
        retryExternalImportWrite: async (_ns: string, fn: any) => fn(memory), visibleEventsForDirectory: () => memory.listAllEvents(),
      }
      for (let i = 0; i < 3; i++) await (StrataGateRuntime.prototype as any).checkAutomaticDreaming.call(internal, now.getTime() + i * 60_001)
      expect(internal.automaticDreamingNamespaces).not.toHaveBeenCalled()
      now = new Date(2026, 11, 30, 0, 1)
      vi.setSystemTime(now)
      await (StrataGateRuntime.prototype as any).checkAutomaticDreaming.call(internal, now.getTime())
      expect(internal.startDreaming).toHaveBeenCalledOnce()
      const next = internal.startDreaming.mock.calls[0][1]
      expect(next.id).not.toBe(run.id)
      expect(next.status).toBe('running')
      if (previousStatus === 'paused') expect(archiveSession).toHaveBeenCalledWith('old-session')
    } finally { diagnostics.close(); await memory.close(); vi.useRealTimers() }
  })
  it('only returns changed discovery versions', () => {
    const discovery = discoverDreaming([], [], [], { 'note:old': 'same' }, { old: 'same', new: 'changed' })
    expect(discovery.versions).toEqual({ 'note:new': 'changed' })
    expect(discovery.units[0]?.noteDates).toEqual(['new'])
  })

  it('redacts diagnostics and retains incidents without changing usage', () => {
    const recorder = new DiagnosticsRecorder(':memory:')
    try {
      const reason = diagnosticText('failed /home/user/private/file https://example.test/x sk-abcdefghijklmnop\nRaw response secret', 300)
      expect(reason).not.toContain('/home/user/private/file')
      expect(reason).not.toContain('example.test')
      expect(reason).not.toContain('sk-abcdefghijklmnop')
      expect(reason).not.toContain('Raw response')
      recorder.record({ namespace: 'workspace', stage: 'dreamingStep', taskId: 'run-1' }, { dreamingFailures: 1 }, { error: reason })
      expect(recorder.todayStageUsage('dreamingStep').effectiveTokens).toBe(0)
      expect(recorder.recentStageIncidents('workspace', 'dreamingStep')).toMatchObject([{ taskId: 'run-1', summary: reason }])
      recorder.flush()
      expect(recorder.recentStageIncidents('workspace', 'dreamingStep')).toHaveLength(1)
    } finally { recorder.close() }
  })

  it('counts distinct local budget-hit days across persisted and pending records', () => {
    vi.useFakeTimers()
    const recorder = new DiagnosticsRecorder(':memory:')
    try {
      const now = new Date(2026, 11, 29, 12).getTime()
      for (const offset of [2, 1, 0]) {
        vi.setSystemTime(new Date(2026, 11, 29 - offset, 12))
        recorder.record({ namespace: 'workspace', stage: 'dreamingStep' }, { dreamingBudgetStops: 1 }, { error: 'budget' })
        if (offset) recorder.flush()
      }
      expect(recorder.recentDreamingBudgetHitDays(7, now, 100)).toHaveLength(3)
    } finally { recorder.close(); vi.useRealTimers() }
  })

  it('stops at the exact budget and suggests an increase only after three hit days', async () => {
    const fake = {
      dreamingSettings: () => ({ dailyTokenBudget: 100_000, autoEnabled: true, disabledNamespaces: [] }),
      diagnostics: { todayStageUsage: () => ({ effectiveTokens: 100_000 }), recentDreamingBudgetHitDays: vi.fn(() => ['a', 'b']), recentStageIncidents: () => [] },
      knownSessions: new Map(), lastMainActivity: 0, agentMemoryRetrievalWeight: 1,
      dreamingDailyUsage: (amount: number, now: number) => StrataGateRuntime.prototype.dreamingDailyUsage.call(fake as never, amount, now),
    }
    expect(fake.dreamingDailyUsage(0, Date.now()).budgetExceeded).toBe(true)
    const schedule = () => StrataGateRuntime.prototype.getDreamingSchedule.call(fake as never, 'workspace', null, Date.now())
    expect((await schedule()).budgetAdvisory).toMatchObject({ shouldSuggestIncrease: false, recentExhaustedDays: 2, suggestedBudget: null })
    fake.diagnostics.recentDreamingBudgetHitDays.mockReturnValue(['a', 'b', 'c'])
    expect((await schedule()).budgetAdvisory).toMatchObject({ shouldSuggestIncrease: true, recentExhaustedDays: 3, suggestedBudget: 5_000_000 })
  })

  it('only flags repeated recent failures or a single authentication failure on the latest failed run', async () => {
    const now = Date.parse('2026-12-29T12:00:00Z')
    const incident = (minutesAgo: number, category = 'network') => ({
      at: new Date(now - minutesAgo * 60_000).toISOString(), category, summary: category === 'authentication' ? 'authentication failed' : 'network 429',
    })
    const failedRun = { status: 'terminated', pauseReason: 'error', updatedAt: new Date(now - 60_000).toISOString() }
    const internal: any = {
      dreamingSettings: () => ({ dailyTokenBudget: 100_000, autoEnabled: true, disabledNamespaces: [] }),
      dreamingDailyUsage: () => ({ budgetExceeded: false }),
      diagnostics: { recentDreamingBudgetHitDays: () => [], recentStageIncidents: () => [] },
      knownSessions: new Map(), lastMainActivity: 0, agentMemoryRetrievalWeight: 0, lastDreamingReportTime: async () => reportsForSchedule.reduce((max, report) => Math.max(max, report.finishedAt), 0),
    }
    let reportsForSchedule: any[] = []
    const schedule = (incidents: ReturnType<typeof incident>[], run: any = failedRun, reports: any[] = []) => {
      internal.diagnostics.recentStageIncidents = () => incidents
      reportsForSchedule = reports
      return StrataGateRuntime.prototype.getDreamingSchedule.call(internal, 'workspace', {
        events: [], agentEvents: [], experiences: [], memoryTopicState: { dreaming: run, dreamingReports: reports },
      } as any, now)
    }
    expect(await schedule([incident(10)])).toMatchObject({ recentFailureCount: 1, needsAttention: false })
    expect(await schedule([incident(10, 'rate-limit'), incident(60, 'rate-limit')])).toMatchObject({ recentFailureCount: 2, lastFailureCategory: 'rate-limit', needsAttention: true })
    expect(await schedule([incident(10), incident(60)], failedRun, [{ finishedAt: now - 30 * 60_000 }]))
      .toMatchObject({ recentFailureCount: 1, needsAttention: false })
    expect(await schedule([incident(10, 'authentication')])).toMatchObject({ recentFailureCount: 1, lastFailureCategory: 'authentication', needsAttention: true })
    expect(await schedule([incident(10), incident(60)], { status: 'completed', updatedAt: new Date(now).toISOString() }))
      .toMatchObject({ needsAttention: false })
  })
})
