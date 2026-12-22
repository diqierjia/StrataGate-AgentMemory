import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { StrataGate, type ExtractionContext, type GraphNode } from '@diqier/stratagate'
import { SqliteStorage } from '@diqier/stratagate/sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { ResolvedConfig } from '../src/config.js'
import type { DshModelBridge } from '../src/llm.js'
import { feedbackDraftUrl, StrataGateRuntime } from '../src/runtime.js'
import { AGENT_FEEDBACK_ENABLED, registerMemoryTools } from '../src/tools.js'
import { dreamingTool } from '../src/dreaming.js'

const fakeModels = {
  run: async <T>(_session: Session, operation: () => Promise<T>): Promise<T> => operation(),
  runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
  isReady: () => true,
  onAdaptersUpdated: () => () => {},
  summarizer: async () => ({
    l0Title: 'turns', l0Tags: [], l1Summary: 'turns', l2Keypoints: [], shouldExtract: false,
  }),
  extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
  projector: async () => ({ reason: 'none', changes: [] }),
  graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
} as unknown as DshModelBridge

const session = {
  id: 'session-runtime',
  header: { id: 'session-runtime', version: 0, createdAt: 0, cwd: 'C:\\work\\project' },
  snapshotEvents: () => [],
  eventAt: () => undefined,
} as unknown as Session

async function enableGraph(runtime: StrataGateRuntime) {
  const preview = await runtime.adminGraphControl('preview') as { token: string }
  await runtime.adminGraphControl('enable', preview.token)
}

function groupedItems<T = Record<string, unknown>>(batch: unknown): T[] {
  return (batch as { groups: Array<{ items: T[] }> }).groups.flatMap((group) => group.items)
}

function turnEvents(turn = 1): SessionEvent[] {
  const offset = (turn - 1) * 4
  const userText = turn === 1 ? 'remember pnpm' : `remember pnpm ${turn}`
  return [
    { type: 'turn/start', seq: offset, time: offset + 1, data: { turn } },
    {
      type: 'user/message', seq: offset + 1, time: offset + 2,
      data: { id: `u${turn}`, role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } },
    },
    {
      type: 'assistant/message', seq: offset + 2, time: offset + 3,
      data: {
        turn, step: 1,
        message: {
          id: `a${turn}`, role: 'assistant', content: [{ type: 'text', text: 'Understood.' }],
          source: { kind: 'model', provider: 'test', model: 'test' },
        },
      },
    },
    { type: 'turn/end', seq: offset + 3, time: offset + 4, data: { turn, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

describe('DSH runtime ingestion', () => {
  it('snapshots and abandons only unresolved batches without changing usage', async () => {
    const runtime = new StrataGateRuntime({ database: ':memory:', namespaceMode: 'session', namespacePrefix: 'test', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, fakeModels)
    const other = { ...session, id: 'other-session' } as Session
    try {
      const memory = await (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(session)
      const block = (await memory.appendTurn({ user: 'secret source text', assistant: 'done', threadId: 'old' })).sealedBlock!
      const event = await memory.addEvent({ title: 'test decision', summary: 'secret source text', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      type Batch = { batchId: string; evidenceRefs: string[] }
      const recorded = await runtime.searchEvents(session, 'decision') as Batch
      await runtime.recordUse(session, 'recorded', [], recorded.batchId)
      const first = await runtime.searchEvents(session, 'decision') as Batch
      const second = await runtime.searchEvents(session, 'decision') as Batch
      const foreign = await runtime.searchEvents(other, 'decision') as Batch
      await runtime.assess(session, { verdict: 'sufficient', evidence_refs: first.evidenceRefs, fit: 'match', missing: '', next_strategy: 'answer' }, first.batchId)
      const snapshot = runtime.pendingBatches(session)
      expect(snapshot).toEqual([
        { batchId: first.batchId, evidenceRefs: first.evidenceRefs, assessment: { sufficiency: 'sufficient', adoptedRefs: first.evidenceRefs } },
        { batchId: second.batchId, evidenceRefs: second.evidenceRefs, assessment: null },
      ])
      expect(JSON.stringify(snapshot)).not.toContain('secret source text')
      const before = memory.exportSnapshot().usageReceipts
      const weight = memory.listEvents().find(item => item.id === event.id)!.weight
      expect(runtime.abandonPendingBatches(session)).toEqual([first.batchId, second.batchId])
      expect(runtime.abandonPendingBatches(session)).toEqual([])
      expect(runtime.pendingBatchIds(other)).toEqual([foreign.batchId])
      expect(runtime.needsRecordUse(session)).toBe(false)
      expect(memory.exportSnapshot().usageReceipts).toEqual(before)
      expect(memory.listEvents().find(item => item.id === event.id)!.weight).toEqual(weight)
      await expect(runtime.assess(session, { verdict: 'wrong', evidence_refs: [], fit: '', missing: '', next_strategy: 'answer' }, first.batchId)).rejects.toThrow('abandoned')
      await expect(runtime.recordUse(session, 'old', [], second.batchId)).rejects.toThrow('abandoned')
      await expect(runtime.recordUse(session, 'default', [])).rejects.toThrow('already recorded')
      await expect(runtime.recordUse(session, 'unknown', [], 'missing')).rejects.toThrow(`Available batches: ${JSON.stringify([recorded.batchId])}.`)
    } finally { await runtime.close() }
  })
  it('lists history and exports immediately after undoing a lazy external import', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-undo-lazy-'))
    const config = { database: join(directory, 'memory.db'), namespaceMode: 'global', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 } as const
    let runtime = new StrataGateRuntime(config, fakeModels)
    const space = () => (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(session)
    try {
      const writer = await space()
      const kept = (await writer.appendTurn({ threadId: String(session.id), user: 'existing history', assistant: 'done', assistantToolCalls: [{ name: 'read', arguments: {}, result: 'original tool output' }] })).sealedBlock!
      const imported = await writer.importExternalMemory({ text: 'An imported independent fact.', extractor: async () => ({ candidates: [{ title: 'Imported', summary: 'An imported independent fact.' }] }), decider: async () => ({ action: 'ADD', confidence: .99 }) })
      await runtime.close()
      runtime = new StrataGateRuntime(config, fakeModels)
      const reader = await space()
      const lazy = reader.listBlocks().find(block => block.id === imported.sourceBlockId)!
      expect(Object.getOwnPropertyDescriptor(lazy, 'l3Condensed')?.get).toBeDefined()
      await reader.undoExternalMemoryImport(imported.sourceBlockId)
      const result = await runtime.blocks(session, 'session') as { results: Array<{ id: string }> }
      expect(result.results.map(block => block.id)).toContain(kept.id)
      const snapshot = reader.exportSnapshot()
      expect(snapshot.blocks.some(block => block.id === imported.sourceBlockId)).toBe(false)
      const surviving = snapshot.blocks.find(block => block.id === kept.id)!
      expect(surviving.l3Condensed).toBe(kept.l3Condensed)
      expect(surviving.l4Readable).toBe(kept.l4Readable)
      expect(surviving.l5Raw.find(message => message.role === 'assistant')!.toolCalls).toEqual(kept.l5Raw.find(message => message.role === 'assistant')!.toolCalls)
    } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }) }
  })
  it('routes cross-workspace evidence and protects ambiguous IDs from writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-cross-workspace-'))
    const runtime = new StrataGateRuntime({ database: join(directory, 'memory.db'), namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, fakeModels)
    const a = { ...session, id: 'cross-a', header: { ...session.header, cwd: 'C:\\work\\Alpha' } } as Session
    const b = { ...session, id: 'cross-b', header: { ...session.header, cwd: 'C:\\work\\Beta' } } as Session
    try {
      const space = (value: Session) => (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(value)
      const ma = await space(a); const mb = await space(b)
      const ba = (await ma.appendTurn({ user: 'shared keyword alpha', assistant: 'yes', threadId: String(a.id) })).sealedBlock!
      const bb = (await mb.appendTurn({ user: 'shared keyword beta', assistant: 'yes', threadId: String(b.id) })).sealedBlock!
      await ma.addEvent({ id: 'duplicate', title: 'shared Alpha', summary: 'alpha', sourceBlockId: ba.id, sourceMessageIds: [] })
      await mb.addEvent({ id: 'duplicate', title: 'shared Beta', summary: 'beta', sourceBlockId: bb.id, sourceMessageIds: [] })
      const unique = await mb.addEvent({ id: 'beta-only', title: 'unique beta keyword', summary: 'beta evidence', sourceBlockId: bb.id, sourceMessageIds: [] })
      const grouped = await runtime.searchEvents(a, 'shared') as { groups: Array<{ workspace: string; items: Array<Record<string, unknown>> }> }
      expect(grouped.groups.map(g => g.workspace)).toEqual(['Alpha', 'Beta'])
      for (const item of grouped.groups.flatMap(g => g.items)) { expect(item).not.toHaveProperty('workspace'); expect(item).not.toHaveProperty('namespace') }
      await expect(runtime.expandEvent(a, 'duplicate')).rejects.toThrow(/Ambiguous ID.*Alpha.*Beta/)
      await expect(runtime.updateAgentMemoryEvent(a, { id: 'duplicate', title: 'bad', userAuthorized: true })).rejects.toThrow(/Ambiguous ID/)
      await expect(runtime.forgetAgentMemory(a, 'duplicate', true)).rejects.toThrow(/Ambiguous ID/)
      await runtime.searchEvents(a, 'shared', { workspace: 'Beta' })
      expect((await runtime.expandEvent(a, 'duplicate') as any).results).toMatchObject({ namespace: runtime.namespaceFor(b) })
      const search = await runtime.searchEvents(a, 'unique beta keyword') as { batchId: string; evidenceRefs: string[] }
      expect(search.evidenceRefs).toContain(`event:${unique.id}`)
      const expanded = await runtime.expandEvent(a, unique.id) as { batchId: string; evidenceRefs: string[]; results: { namespace: string } }
      expect(expanded.results.namespace).toBe(runtime.namespaceFor(b))
      const before = mb.listAllEvents().find(e => e.id === unique.id)!.weight.mentionCount
      await runtime.assess(a, { verdict: 'sufficient', evidence_refs: expanded.evidenceRefs, fit: 'matched', missing: '', next_strategy: 'answer' }, expanded.batchId)
      await runtime.recordUse(a, 'cross-workspace', expanded.evidenceRefs, expanded.batchId)
      expect(mb.listAllEvents().find(e => e.id === unique.id)!.weight.mentionCount).toBe(before + 1)
      await runtime.updateAgentMemoryEvent(a, { id: 'duplicate', title: 'Beta corrected', userAuthorized: true, workspace: 'Beta' })
      expect(mb.listAllEvents().find(e => e.id === 'duplicate')!.title).toBe('Beta corrected')
      expect(ma.listAllEvents().find(e => e.id === 'duplicate')!.title).toBe('shared Alpha')
      await runtime.forgetAgentMemory(a, 'duplicate', true, undefined, runtime.namespaceFor(b))
      expect(mb.listAllEvents().find(e => e.id === 'duplicate')!.status).toBe('forgotten')
      expect(ma.listAllEvents().find(e => e.id === 'duplicate')!.status).toBe('active')
    } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }) }
  })
  it('keeps automatic memory local and lists only other populated workspace names', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-directory-scope-'))
    const runtime = new StrataGateRuntime({ database: join(directory, 'memory.db'), namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, fakeModels)
    const a = { ...session, id: 'workspace-a-session', header: { ...session.header, cwd: 'C:\\work\\Alpha' } } as Session
    const b = { ...session, id: 'workspace-b-session', header: { ...session.header, cwd: 'C:\\work\\Beta' } } as Session
    const empty = { ...session, id: 'workspace-empty-session', header: { ...session.header, cwd: 'C:\\work\\Empty' } } as Session
    try {
      const space = (value: Session) => (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(value)
      const ma = await space(a); const mb = await space(b); await space(empty)
      const ba = (await ma.appendTurn({ user: 'alpha local conversation', assistant: 'yes', threadId: String(a.id) })).sealedBlock!
      const bb = (await mb.appendTurn({ user: 'beta secret conversation', assistant: 'yes', threadId: String(b.id) })).sealedBlock!
      await ma.addEvent({ title: 'Alpha local topic', summary: 'alpha local detail', sourceBlockId: ba.id, sourceMessageIds: [ba.l5Raw[0]!.id] })
      await mb.addEvent({ title: 'Beta private topic', summary: 'beta private detail', sourceBlockId: bb.id, sourceMessageIds: [bb.l5Raw[0]!.id] })
      const open = vi.spyOn(StrataGate, 'openWithStorage')
      const result = await runtime.buildMemoryDirectory(a)
      expect(open).not.toHaveBeenCalled()
      expect(await runtime.buildMemoryDirectory(a)).toBe(result)
      open.mockRestore()
      expect(result).toContain('Alpha local topic')
      expect(result).toContain('其他有记忆的工作区：Beta')
      expect(result).not.toContain('Beta private topic')
      expect(result).not.toContain('Empty')
      const auto = await runtime.buildAutoContext(a)
      expect(auto).not.toContain('beta secret conversation')
      expect(auto).not.toContain('Beta private topic')
      expect((await runtime.buildDailyContext(a))).toContain('Current workspace: Alpha')
    } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('does not automatically inject unattributed legacy global memory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-global-boundary-'))
    const runtime = new StrataGateRuntime({ database: join(directory, 'memory.db'), namespaceMode: 'global', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, fakeModels)
    try {
      const memory = await (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(session)
      const block = (await memory.appendTurn({ user: 'unattributed private record', assistant: 'yes', threadId: String(session.id) })).sealedBlock!
      await memory.addEvent({ title: 'unattributed topic', summary: 'private', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      const sync = vi.spyOn(runtime as unknown as { syncRequestSurface(value: Session, memory: StrataGate): Promise<void> }, 'syncRequestSurface')
      expect(await runtime.buildAutoContext(session)).toBe('')
      expect(sync).toHaveBeenCalledWith(session, memory)
      expect(await runtime.buildMemoryDirectory(session)).not.toContain('unattributed topic')
    } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('memory_search recovers historical malformed participants without losing valid Events', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue-102-tool-'))
    const database = join(directory, 'memory.db')
    const config: ResolvedConfig = {
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }
    let runtime = new StrataGateRuntime(config, fakeModels)
    try {
      const memory = await (runtime as unknown as { space(value: Session): Promise<StrataGate> }).space(session)
      const block = (await memory.appendTurn({ user: 'Use SQLite.', assistant: 'Recorded.', threadId: String(session.id) })).sealedBlock!
      const add = (title: string, participants?: string[]) => memory.addEvent({
        title, summary: 'The project selected SQLite.', sourceBlockId: block.id,
        sourceMessageIds: [block.l5Raw[0]!.id], temporal: { ...(participants ? { participants } : {}), eventType: 'decision' },
      })
      const healthy = await add('Healthy SQLite decision', ['用户', '助手'])
      const dirty = await add('Historical SQLite decision')
      await runtime.close()
      const db = new DatabaseSync(database)
      try {
        db.prepare('UPDATE events SET temporal_json = ? WHERE id = ?').run(
          JSON.stringify({ eventType: 'decision', participants: { item: ['用户', '助手'] } }), dirty.id,
        )
      } finally { db.close() }
      runtime = new StrataGateRuntime(config, fakeModels)
      const register = vi.fn()
      registerMemoryTools({ tools: { register } } as unknown as Parameters<typeof registerMemoryTools>[0], runtime)
      const tool = register.mock.calls.map(([registered]) => registered).find(({ name }) => name === 'memory_search')!
      const exec = { agent: { session } }
      const batch = await tool.execute({ kind: 'events', query: 'SQLite' }, exec) as { results: Array<{ id: string; temporal: unknown }> }
      expect(groupedItems<any>(batch).map(({ id }) => id)).toEqual(expect.arrayContaining([healthy.id, dirty.id]))
      expect(groupedItems<any>(batch).find(({ id }) => id === dirty.id)!.temporal).toEqual({ eventType: 'decision' })
      const filtered = await tool.execute({ kind: 'events', query: '', participants: ['用户'] }, exec) as { results: Array<{ id: string }> }
      expect(groupedItems<any>(filtered).map(({ id }) => id)).toEqual([healthy.id])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('derives the displayed data directory from the resolved database path and opens that exact directory', async () => {
    const database = join('relative-stratagate-data', 'memory.db')
    const opened: string[] = []
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels, undefined, undefined, undefined, async (path) => { opened.push(path) })
    try {
      const expected = resolve('relative-stratagate-data')
      expect(runtime.adminDataDirectory()).toBe(expected)
      await expect(runtime.adminOpenDataDirectory(new AbortController().signal)).resolves.toEqual({ opened: true, path: expected })
      expect(opened).toEqual([expected])
    } finally {
      await runtime.close()
    }
  })

  it.each(['pending', 'legacy-name-schema-terminal'] as const)('consumes persisted %s graph jobs without a new host session event', async (jobState) => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-background-worker-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:background-worker'
    const summarizer = async () => ({
      l0Title: 'worker', l0Tags: [], l1Summary: 'worker', l2Keypoints: [], shouldExtract: true,
    })
    try {
      const seed = await StrataGate.open({
        graphEnabled: true,
        database, namespace, blockTurnSize: 1,
        graphProjector: async () => ({ reason: 'projected', nodes: [], edges: [] }),
      })
      await seed.appendTurn({ user: 'seed event', assistant: 'saved', threadId: 'seed-session' }, { deferDerivation: true })
      const block = seed.listBlocks()[0]!
      await seed.addEvent({
        title: 'Background worker event', summary: 'A durable event for worker recovery.',
        sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      })
      expect(seed.listGraphProjectionJobs()).toHaveLength(1)
      if (jobState === 'legacy-name-schema-terminal') {
        const job = seed.listGraphProjectionJobs()[0]!
        delete job.nameProvenanceRecoveryVersion
        job.attempts = 3
        await seed.failGraphProjection(job.id, new Error(
          'StrataGate model did not produce a valid stratagate_project_knowledge_graph call after 2 attempts: '
          + 'StrataGate stratagate_project_knowledge_graph arguments were invalid: "nodes[0].metadataProvenance.name[0]" must be a string',
        ))
        expect(job).toMatchObject({ status: 'failed', attempts: 3, nextRetryAt: null })
      }
      await seed.close()

      const runtime = new StrataGateRuntime({
        database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
        blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
      }, {
        ...fakeModels,
        graphProjector: async () => ({ reason: 'projected', nodes: [], edges: [] }),
      } as unknown as DshModelBridge)
      try {
        await enableGraph(runtime)
        await vi.waitFor(async () => {
          const snapshot = await runtime.adminSnapshot(namespace)
          expect(snapshot?.graphProjectionJobs).toEqual([
            expect.objectContaining({ status: 'completed', attempts: 1, nameProvenanceRecoveryVersion: 1 }),
          ])
          expect(snapshot?.blocks).toEqual([
            expect.objectContaining({ id: block.id, processingStatus: 'ready' }),
          ])
          expect(snapshot?.summaryJobs).toEqual([
            expect.objectContaining({ blockId: block.id, status: 'succeeded', attempts: 1 }),
          ])
        }, { timeout: 5_000, interval: 100 })
      } finally {
        await runtime.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps model jobs unclaimed until an adapter update wakes the worker', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-adapter-ready-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:adapter-ready'
    let ready = false
    let adapterUpdated = () => {}
    const disposeAdaptersUpdated = vi.fn()
    const summaryCalls = vi.fn()
    const extractionCalls = vi.fn()
    const graphCalls = vi.fn()
    const runDetached = vi.fn(async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation())
    try {
      const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
      await seed.appendTurn(
        { user: 'remember the adapter startup race', assistant: 'saved', threadId: 'seed-session' },
        { deferDerivation: true },
      )
      const blockId = seed.listBlocks()[0]!.id
      await seed.close()

      const runtime = new StrataGateRuntime({
        database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
        blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
      }, {
        ...fakeModels,
        isReady: () => ready,
        onAdaptersUpdated: (listener: () => void) => {
          adapterUpdated = listener
          return disposeAdaptersUpdated
        },
        runDetached,
        summarizer: async () => {
          summaryCalls()
          return { l0Title: 'ready', l0Tags: [], l1Summary: 'ready', l2Keypoints: [], shouldExtract: true }
        },
        extractor: async ({ target }: ExtractionContext) => {
          extractionCalls()
          return {
            shouldExtract: true,
            reason: 'durable event',
            events: [{
              title: 'Adapter became ready', summary: 'Pending work resumed automatically.',
              sourceMessageIds: [target.l5Raw[0]!.id],
            }],
          }
        },
        graphProjector: async () => {
          graphCalls()
          return { reason: 'projected', nodes: [], edges: [] }
        },
      } as unknown as DshModelBridge)
      try {
        await enableGraph(runtime)
        await (runtime as unknown as { runBackgroundNamespace: (value: string) => Promise<void> })
          .runBackgroundNamespace(namespace)
        await new Promise((resolve) => setTimeout(resolve, 350))
        const waiting = await runtime.adminSnapshot(namespace)
        expect(waiting?.summaryJobs).toEqual([
          expect.objectContaining({ blockId, status: 'pending', attempts: 0 }),
        ])
        expect(waiting?.extractionJobs).toEqual([])
        expect(waiting?.graphProjectionJobs).toEqual([])
        expect(runDetached).not.toHaveBeenCalled()
        expect(summaryCalls).not.toHaveBeenCalled()

        ready = true
        adapterUpdated()
        await vi.waitFor(async () => {
          const resumed = await runtime.adminSnapshot(namespace)
          expect(resumed?.summaryJobs).toEqual([
            expect.objectContaining({ status: 'succeeded', attempts: 1 }),
          ])
          expect(resumed?.extractionJobs).toEqual([
            expect.objectContaining({ status: 'succeeded', attempts: 1 }),
          ])
          expect(resumed?.graphProjectionJobs).toEqual([
            expect.objectContaining({ status: 'completed', attempts: 1 }),
          ])
        }, { timeout: 2_000, interval: 25 })
        expect(runDetached).toHaveBeenCalledTimes(1)
        expect(summaryCalls).toHaveBeenCalledTimes(1)
        expect(extractionCalls).toHaveBeenCalledTimes(1)
        expect(graphCalls).toHaveBeenCalledTimes(1)

        adapterUpdated()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(runDetached).toHaveBeenCalledTimes(1)
      } finally {
        await runtime.close()
      }
      expect(disposeAdaptersUpdated).toHaveBeenCalledTimes(1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps genuine model failures on the existing three-attempt Core budget', async () => {
    const summaryCalls = vi.fn(async () => {
      throw new Error('provider request failed')
    })
    const runtime = new StrataGateRuntime({
      database: ':memory:', namespaceMode: 'session', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, { ...fakeModels, summarizer: summaryCalls } as unknown as DshModelBridge)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      await memory.appendTurn(
        { user: 'this is a real model failure', assistant: 'saved', threadId: String(session.id) },
        { deferDerivation: true },
      )
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await memory.resumePendingWork({ retryFailed: true, threadId: String(session.id) })
      }
      expect(summaryCalls).toHaveBeenCalledTimes(3)
      expect(memory.listSummaryJobs()).toEqual([
        expect.objectContaining({ status: 'failed', attempts: 3, nextRetryAt: null }),
      ])
    } finally {
      await runtime.close()
    }
  })

  it('does not wake the detached model runner for a terminal Graph failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-terminal-graph-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:terminal-graph'
    try {
      const seed = await StrataGate.open({
        graphEnabled: true,
        database, namespace, blockTurnSize: 1,
        summarizer: async () => ({ l0Title: 'ready', l0Tags: [], l1Summary: 'ready', l2Keypoints: [], shouldExtract: false }),
        graphProjector: async () => ({ reason: 'unused', nodes: [], edges: [] }),
      })
      await seed.appendTurn({ user: 'source', assistant: 'stored' })
      const block = seed.listBlocks()[0]!
      await seed.addEvent({
        title: 'Terminal Graph failure', summary: 'Must never wake the worker again.',
        sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      })
      const claim = await seed.claimNextGraphProjection()
      await seed.failGraphProjection(claim!.jobId, new Error('permanent failure'))
      await seed.close()

      const sqlite = new DatabaseSync(database)
      const row = sqlite.prepare('SELECT jobs_json FROM graph_state WHERE namespace = ?')
        .get(namespace) as { jobs_json: string }
      const jobs = JSON.parse(row.jobs_json) as Array<{ attempts: number; nextRetryAt: string | null }>
      jobs[0]!.attempts = 125
      jobs[0]!.nextRetryAt = '2020-01-01T00:00:00.000Z'
      sqlite.prepare('UPDATE graph_state SET jobs_json = ? WHERE namespace = ?')
        .run(JSON.stringify(jobs), namespace)
      sqlite.close()

      const runDetached = vi.fn(async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation())
      const runtime = new StrataGateRuntime({
        database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
        blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
      }, { ...fakeModels, runDetached } as unknown as DshModelBridge)
      try {
        await (runtime as unknown as { runBackgroundNamespace: (value: string) => Promise<void> })
          .runBackgroundNamespace(namespace)
        expect(runDetached).not.toHaveBeenCalled()
      } finally {
        await runtime.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists local drafts while keeping background error signals quiet', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-feedback-'))
    const database = join(directory, 'memory.db')
    const config = {
      database, namespaceMode: 'project' as const, namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }
    const first = new StrataGateRuntime(config, fakeModels, undefined, undefined, () => 'http://127.0.0.1:10259')
    try {
      const prepared = await first.prepareFeedback(session, {
        title: '  Draft title  ',
        description: 'Observed failure.',
        reproduction: [' First step ', '', 'Second step'],
        errorContext: 'EACCES',
      }) as Record<string, unknown>
      const feedbackUrl = feedbackDraftUrl(first.namespaceFor(session), 'http://127.0.0.1:10259')
      expect(prepared).toMatchObject({
        prepared: true,
        draftCreated: true,
        submitted: false,
        namespace: first.namespaceFor(session),
        feedbackUrl,
        message: `反馈草稿已保存在本地，邮件尚未发送。\n\n[打开反馈草稿](${feedbackUrl})`,
      })
      expect(prepared).not.toHaveProperty('draft')
      expect(feedbackUrl).toContain('namespace=' + encodeURIComponent(first.namespaceFor(session)))
      expect(feedbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:10259\/\?settings=stratagate-memory&stratagateView=feedback&namespace=/)
      expect(feedbackDraftUrl(first.namespaceFor(session))).toMatch(/^\/\?settings=stratagate-memory&stratagateView=feedback&namespace=/)

      const now = Date.parse('2026-09-04T00:00:00.000Z')
      first.notePluginError(session, new Error('write failed'))
      expect(first.takeFeedbackSuggestion(session, now)).toBe('')
      first.notePluginError(session, new Error('again'))
      expect(first.takeFeedbackSuggestion(session, now + 4 * 24 * 60 * 60 * 1_000)).toBe('')
    } finally {
      await first.close()
    }

    const second = new StrataGateRuntime(config, fakeModels)
    try {
      expect(second.adminFeedbackDraft(second.namespaceFor(session))).toMatchObject({
        draft: { title: 'Draft title', description: 'Observed failure.', errorContext: 'EACCES' },
      })
      expect(second.adminSaveFeedbackDraft(second.namespaceFor(session), { bodyMarkdown: '' })).toMatchObject({
        draft: { title: 'Draft title', description: '', reproduction: [], expected: '', actual: '', errorContext: '' },
      })
      const afterCooldown = Date.parse('2026-09-10T00:00:00.000Z')
      second.notePluginError(session, new Error('later failure'))
      expect(second.takeFeedbackSuggestion(session, afterCooldown)).toBe('')
    } finally {
      await second.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('patches feedback drafts without dropping omitted fields or losing manual bodyMarkdown', async () => {
    const runtime = new StrataGateRuntime({
      database: ':memory:', namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const namespace = runtime.namespaceFor(session)
      await runtime.prepareFeedback(session, {
        title: 'Original title', description: 'Original description', reproduction: ['step one', 'step two'],
        expected: 'Original expected', actual: 'Original actual', errorContext: 'Original error',
      })
      await runtime.prepareFeedback(session, { title: 'New title' })
      expect(runtime.adminFeedbackDraft(namespace).draft).toMatchObject({
        title: 'New title', description: 'Original description', reproduction: ['step one', 'step two'],
        expected: 'Original expected', actual: 'Original actual', errorContext: 'Original error',
      })
      await runtime.prepareFeedback(session, { expected: 'New expected' })
      expect(runtime.adminFeedbackDraft(namespace).draft).toMatchObject({
        title: 'New title', description: 'Original description', reproduction: ['step one', 'step two'],
        expected: 'New expected', actual: 'Original actual', errorContext: 'Original error',
      })
      await runtime.prepareFeedback(session, { reproduction: ['new step'] })
      expect(runtime.adminFeedbackDraft(namespace).draft).toMatchObject({
        title: 'New title', description: 'Original description', reproduction: ['new step'],
        expected: 'New expected', actual: 'Original actual', errorContext: 'Original error',
      })
      const withBody = runtime.adminSaveFeedbackDraft(namespace, { bodyMarkdown: '## 问题描述\n\nManual body.\n\n## 自定义备注\n\nKeep this custom section.' }).draft
      expect(withBody.bodyMarkdown).toContain('Manual body.')
      await runtime.prepareFeedback(session, { title: 'Manual body title patch' })
      expect(runtime.adminFeedbackDraft(namespace).draft?.bodyMarkdown).toContain('Keep this custom section.')
      await runtime.prepareFeedback(session, { reproduction: ['repro step after manual edit'] })
      expect(runtime.adminFeedbackDraft(namespace).draft?.bodyMarkdown).toContain('1. repro step after manual edit')
      await runtime.prepareFeedback(session, { expected: 'Latest expected' })
      const afterStructuredUpdate = runtime.adminFeedbackDraft(namespace).draft!
      expect(afterStructuredUpdate).toMatchObject({
        title: 'Manual body title patch', description: '', reproduction: ['repro step after manual edit'],
        expected: 'Latest expected', actual: '', errorContext: '',
      })
      expect(afterStructuredUpdate.bodyMarkdown).toContain('Manual body.')
      expect(afterStructuredUpdate.bodyMarkdown).toContain('## 自定义备注')
      expect(afterStructuredUpdate.bodyMarkdown).toContain('Keep this custom section.')
      expect(afterStructuredUpdate.bodyMarkdown).toContain('Latest expected')
      const afterBodyClear = runtime.adminSaveFeedbackDraft(namespace, { bodyMarkdown: '' }).draft
      expect(afterBodyClear).toMatchObject({
        title: 'Manual body title patch', description: '', reproduction: [], expected: '', actual: '', errorContext: '',
      })
      expect(afterBodyClear.bodyMarkdown).toBeUndefined()
      await runtime.prepareFeedback(session, { actual: 'Actual after explicit body clear' })
      expect(runtime.adminFeedbackDraft(namespace).draft).toMatchObject({
        title: 'Manual body title patch', description: '', reproduction: [], expected: '',
        actual: 'Actual after explicit body clear', errorContext: '',
      })
      expect(runtime.adminFeedbackDraft(namespace).draft?.bodyMarkdown).toBeUndefined()
    } finally {
      await runtime.close()
    }
  })

  it('patches only a real top-level Markdown section and preserves lookalikes in text and fences', async () => {
    const runtime = new StrataGateRuntime({
      database: ':memory:', namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const namespace = runtime.namespaceFor(session)
      const bodyMarkdown = [
        'Intro with literal ## 预期行为 text.',
        '',
        '### 预期行为',
        '',
        'Keep the custom level-three section.',
        '',
        '```md',
        '## 预期行为',
        'code sample must remain untouched',
        '~~~',
        'mixed fence must remain inside the backtick fence',
        '```',
        '',
        '~~~~md',
        '```',
        'long fence content must remain inside',
        '~~~~',
        '',
        '    ## 预期行为',
        '    indented code must remain untouched',
        '',
        '## 预期行为',
        '',
        'Old expected content.',
        '',
        '## 自定义备注',
        '',
        'Keep this custom section.',
      ].join('\n')
      runtime.adminSaveFeedbackDraft(namespace, { bodyMarkdown })
      await runtime.prepareFeedback(session, { expected: 'New expected content.' })
      const updated = runtime.adminFeedbackDraft(namespace).draft?.bodyMarkdown || ''
      expect(updated).toContain('Intro with literal ## 预期行为 text.')
      expect(updated).toContain('### 预期行为')
      expect(updated).toContain('Keep the custom level-three section.')
      expect(updated).toContain('```md\n## 预期行为\ncode sample must remain untouched')
      expect(updated).toContain('mixed fence must remain inside the backtick fence\n```')
      expect(updated).toContain('~~~\nmixed fence must remain inside the backtick fence\n```')
      expect(updated).toContain('~~~~md\n```\nlong fence content must remain inside\n~~~~')
      expect(updated).toContain('    ## 预期行为\n    indented code must remain untouched')
      expect(updated).toContain('## 预期行为\n\nNew expected content.')
      expect(updated).not.toContain('## 预期行为\n\nOld expected content.')
      expect(updated).toContain('## 自定义备注\n\nKeep this custom section.')
    } finally {
      await runtime.close()
    }
  })

  it('does not create an unseen workspace until an external import starts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-import-new-workspace-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:0123456789abcdef0123'
    const models = { ...fakeModels,
      runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
      externalMemoryExtractor: async () => ({ candidates: [{ title: '导入记忆', summary: '新工作区。' }] }),
      externalMemoryDecider: async () => ({ action: 'ADD' as const, confidence: 0.99 }),
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
    try {
      expect(await runtime.adminExternalMemoryStatus(namespace)).toEqual({ job: null })
      expect(await runtime.adminNamespaces()).toEqual([])
      const started = await runtime.adminPreviewExternalMemory(namespace, '{broken') as { jobId: string }
      expect(await runtime.adminNamespaces()).toContain(namespace)
      await vi.waitFor(async () => expect(await runtime.adminExternalMemoryStatus(namespace, started.jobId)).toMatchObject({ status: 'awaiting_confirmation' }))
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('runs malformed external-memory recovery in a resumable background job', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-import-job-'))
    const database = join(directory, 'memory.db')
    const models = {
      ...fakeModels,
      runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
      externalMemoryExtractor: async () => ({ candidates: [{ title: '恢复记忆', summary: '从损坏输入恢复。' }] }),
      externalMemoryDecider: async () => ({ action: 'ADD' as const, confidence: 0.99 }),
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    try {
      await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      const namespace = (await runtime.adminNamespaces())[0]!
      const started = await runtime.adminPreviewExternalMemory(namespace, '{broken') as { jobId: string; status: string }
      expect(started.status).toBe('extracting')
      await vi.waitFor(async () => {
        const status = await runtime.adminExternalMemoryStatus(namespace, started.jobId) as { status: string; processedCount: number }
        expect(status).toMatchObject({ status: 'awaiting_confirmation', processedCount: 1 })
      })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('completes malformed external-memory recovery after revisions change during the model call without rerunning it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-import-conflict-'))
    const database = join(directory, 'memory.db')
    let releaseExtraction!: (result: { candidates: Array<{ title: string; summary: string }> }) => void
    let markExtractorStarted!: () => void
    const extractionPending = new Promise<{ candidates: Array<{ title: string; summary: string }> }>((resolve) => {
      releaseExtraction = resolve
    })
    const extractorStarted = new Promise<void>((resolve) => {
      markExtractorStarted = resolve
    })
    let extractorCalls = 0
    let deciderCalls = 0
    const models = {
      ...fakeModels,
      runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
      externalMemoryExtractor: async () => {
        extractorCalls += 1
        markExtractorStarted()
        return extractionPending
      },
      externalMemoryDecider: async () => {
        deciderCalls += 1
        return { action: 'ADD' as const, confidence: 0.99 }
      },
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      const namespace = runtime.namespaceFor(session)
      const job = await memory.createExternalMemoryImportJob('{broken json')
      ;(runtime as unknown as { scheduleExternalMemoryImport: (key: string, id: string) => void })
        .scheduleExternalMemoryImport(namespace, job.id)
      await extractorStarted

      const storage = new SqliteStorage({ filename: database })
      try {
        for (let index = 0; index < 2; index += 1) {
          const loaded = await storage.load(namespace)
          expect(loaded).not.toBeNull()
          await storage.save(namespace, loaded!.snapshot, loaded!.revision)
        }
      } finally {
        await storage.close()
      }
      releaseExtraction({ candidates: [{ title: '模型等待期间发生写入', summary: '后台任务应复用已经得到的恢复结果。' }] })

      await vi.waitFor(async () => {
        const status = await runtime.adminExternalMemoryStatus(namespace, job.id) as { status: string }
        expect(status.status).toBe('awaiting_confirmation')
      })
      expect(extractorCalls).toBe(1)
      expect(deciderCalls).toBe(0)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reloads the latest namespace revision before retrying a failed import', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-import-stale-retry-'))
    const database = join(directory, 'memory.db')
    const models = {
      ...fakeModels,
      runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
      externalMemoryExtractor: async () => ({ candidates: [{ title: '重试恢复', summary: '使用最新数据库 revision。' }] }),
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      const namespace = runtime.namespaceFor(session)
      const job = await memory.createExternalMemoryImportJob('{broken json')
      await memory.failExternalMemoryImportJob(job.id, new Error('temporary failure'))
      const storage = new SqliteStorage({ filename: database })
      try {
        const loaded = await storage.load(namespace)
        await storage.save(namespace, loaded!.snapshot, loaded!.revision)
      } finally {
        await storage.close()
      }
      const retried = await runtime.adminRetryExternalMemory(namespace, job.id) as { status: string }
      expect(retried.status).toBe('extracting')
      await vi.waitFor(async () => {
        const status = await runtime.adminExternalMemoryStatus(namespace, job.id) as { status: string }
        expect(status.status).toBe('awaiting_confirmation')
      })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('imports valid JSON immediately without calling externalMemoryDecider and triggers Dreaming according to autoEnabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-import-dreaming-'))
    const database = join(directory, 'memory.db')
    let deciderCalls = 0
    const hostRuns: string[] = []
    const models = {
      ...fakeModels,
      isReady: () => true,
      runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
      externalMemoryDecider: async () => {
        deciderCalls += 1
        return { action: 'ADD' as const, confidence: 0.99 }
      },
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    runtime.setDreamingHost({
      open: async () => 'dreaming-session',
      run: async (_ns, run) => { hostRuns.push(run.id) },
      close: async () => {},
    }, 'memory')
    try {
      const namespace = runtime.namespaceFor(session)
      const payload = JSON.stringify({
        schemaVersion: 'stratagate.external-memory.v2',
        sourceType: 'external_ai_memory_export',
        candidates: [
          { title: '偏好简洁回答', summary: '回答保持简洁直接。' },
          { title: '偏好简洁回答', summary: '回答保持简洁直接。' },
          { title: '常用 Windows', summary: '主力开发环境为 Windows 11。' },
        ],
      })
      const preview = await runtime.adminPreviewExternalMemory(namespace, payload) as { jobId: string; status: string; decisions: Array<{ action: string }> }
      expect(preview.status).toBe('ready')
      expect(preview.decisions.map(d => d.action)).toEqual(['ADD', 'IGNORE', 'ADD'])
      expect(deciderCalls).toBe(0)

      // When autoEnabled is false, commit does NOT auto-start Dreaming.
      await runtime.adminUpdateDreamingSettings(namespace, { autoEnabled: false })
      const committedOff = await runtime.adminCommitExternalMemory(namespace, preview.jobId, []) as {
        importedCount: number
        dreaming: { autoEnabled: boolean; started: boolean; reason?: string }
      }
      expect(committedOff.importedCount).toBe(2)
      expect(committedOff.dreaming).toMatchObject({ autoEnabled: false, started: false })
      expect(hostRuns).toHaveLength(0)

      // When autoEnabled is true, commit auto-starts Dreaming immediately (bypassing idle/24h cooldown).
      await runtime.adminUpdateDreamingSettings(namespace, { autoEnabled: true })
      const preview2 = await runtime.adminPreviewExternalMemory(namespace, JSON.stringify({
        schemaVersion: 'stratagate.external-memory.v2',
        sourceType: 'external_ai_memory_export',
        candidates: [{ title: '使用 TypeScript', summary: '后端主要使用 TypeScript。' }],
      })) as { jobId: string; status: string }
      expect(preview2.status).toBe('ready')
      const committedOn = await runtime.adminCommitExternalMemory(namespace, preview2.jobId, []) as {
        importedCount: number
        dreaming: { autoEnabled: boolean; started: boolean; runId?: string }
      }
      expect(committedOn.importedCount).toBe(1)
      expect(committedOn.dreaming).toMatchObject({ autoEnabled: true, started: true })
      expect(committedOn.dreaming.runId).toBeTruthy()
      await vi.waitFor(() => expect(hostRuns).toContain(committedOn.dreaming.runId!))
      expect(deciderCalls).toBe(0)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('retries one terminally failed Block Summary from the admin surface', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-summary-retry-'))
    const database = join(directory, 'memory.db')
    let shouldFail = true
    let summaryCalls = 0
    const models = {
      ...fakeModels,
      summarizer: async () => {
        summaryCalls += 1
        if (shouldFail) throw new Error('invalid API key')
        return { l0Title: 'retried', l0Tags: [], l1Summary: 'retried', l2Keypoints: [], shouldExtract: false }
      },
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      await memory.appendTurn({ user: 'retry this summary', assistant: 'saved', threadId: String(session.id) })
      await memory.resumePendingWork({ retryFailed: true })
      await memory.resumePendingWork({ retryFailed: true })
      const block = memory.listBlocks()[0]!
      expect(memory.listSummaryJobs()[0]).toMatchObject({ status: 'failed', attempts: 3, nextRetryAt: null })

      shouldFail = false
      const [result, duplicate] = await Promise.all([
        runtime.adminRetryBlockSummary(runtime.namespaceFor(session), block.id),
        runtime.adminRetryBlockSummary(runtime.namespaceFor(session), block.id),
      ]) as Array<{
        ready: boolean; processingStatus: string; summaryJob: { status: string; attempts: number }
      }>
      expect(result).toMatchObject({
        ready: true,
        processingStatus: 'ready',
        summaryJob: { status: 'succeeded', attempts: 1 },
      })
      expect(duplicate).toEqual(result)
      expect(summaryCalls).toBe(4)
      expect(memory.listExtractionJobs()[0]).toMatchObject({ blockId: block.id, status: 'skipped' })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('retries Event extraction without rerunning a successful Summary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-extraction-retry-'))
    const database = join(directory, 'memory.db')
    let shouldFail = true
    let summaryCalls = 0
    let extractionCalls = 0
    const models = {
      ...fakeModels,
      summarizer: async () => {
        summaryCalls += 1
        return { l0Title: 'event', l0Tags: [], l1Summary: 'event', l2Keypoints: [], shouldExtract: true }
      },
      extractor: async () => {
        extractionCalls += 1
        if (shouldFail) throw new Error('StrataGate structured model task timed out after 45000ms')
        return { shouldExtract: false, reason: 'nothing durable', events: [] }
      },
    } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(session)
      await memory.appendTurn({ user: 'retry extraction', assistant: 'saved', threadId: String(session.id) })
      await memory.resumePendingWork({ retryFailed: true })
      await memory.resumePendingWork({ retryFailed: true })
      const block = memory.listBlocks()[0]!
      expect(memory.listExtractionJobs()[0]).toMatchObject({ status: 'failed', attempts: 3, nextRetryAt: null })

      shouldFail = false
      const result = await runtime.adminRetryJob(runtime.namespaceFor(session), 'event-extraction', block.id) as {
        kind: string; status: string; ready: boolean
      }
      expect(result).toMatchObject({ kind: 'event-extraction', status: 'skipped', ready: true })
      expect(summaryCalls).toBe(1)
      expect(extractionCalls).toBe(4)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('returns compact event/graph/raw cards while expand preserves full details', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-compact-search-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    const active = { ...session, id: 'compact-session', header: { ...session.header, id: 'compact-session' } } as unknown as Session
    try {
        await enableGraph(runtime)
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(active)
      await memory.appendTurn({ user: 'Remember the memory plugin release.', assistant: 'Saved.', threadId: String(active.id) })
      const block = memory.listBlocks()[0]!
      const event = await memory.addEvent({
        title: 'Memory plugin released',
        summary: 'The memory plugin was released.',
        quotes: ['Exact source quote.'],
        sourceMessageIds: [block.l5Raw[0]!.id],
        sourceBlockId: block.id,
        temporal: { happenedStart: '2026-08-20T00:00:00Z', eventType: 'release' },
      })
      const projection = await memory.claimNextGraphProjection()
      expect(projection).not.toBeNull()
      await memory.completeGraphProjection(projection!.jobId, {
        reason: 'graph',
        nodes: [
          { ref: 'project', name: 'StrataGate', type: 'project', tags: ['memory plugin'], metadataProvenance: {
            name: [event.id], tags: [{ value: 'memory plugin', sourceEventIds: [event.id] }],
          }, state: 'released', sourceEventIds: [event.id] },
          { ref: 'tool', name: 'MCP tool', type: 'tool', metadataProvenance: { name: [event.id] }, sourceEventIds: [event.id] },
          { ref: 'tool-name', name: 'StrataGate', type: 'tool', tags: ['cli'], metadataProvenance: {
            name: [event.id], tags: [{ value: 'cli', sourceEventIds: [event.id] }],
          }, sourceEventIds: [event.id] },
        ],
        edges: [{ fromRef: 'project', toRef: 'tool', relation: 'memory plugin', sourceEventIds: [event.id] }],
      })

      const eventBatch = await runtime.searchEvents(active, 'memory plugin') as { results: Array<Record<string, unknown>>; evidenceRefs: string[] }
      expect(groupedItems<any>(eventBatch)[0]).toMatchObject({ id: event.id, title: event.title, summary: event.summary, rankScore: expect.any(Number) })
      expect(groupedItems<any>(eventBatch)[0]).not.toHaveProperty('narrative')
      expect(groupedItems<any>(eventBatch)[0]).not.toHaveProperty('quotes')
      expect(groupedItems<any>(eventBatch)[0]).not.toHaveProperty('sourceMessageIds')
      expect(groupedItems<any>(eventBatch)[0]).not.toHaveProperty('score')
      expect(groupedItems<any>(eventBatch)[0]?.scoreMeaning).toContain('not confidence')

      const expandedEvent = await runtime.expandEvent(active, event.id) as { results: { summary: string; quotes: string[]; sourceMessageIds: string[] } }
      expect(expandedEvent.results.summary).toBe('The memory plugin was released.')
      expect(expandedEvent.results).not.toHaveProperty('narrative')
      expect(expandedEvent.results.quotes).toEqual(['Exact source quote.'])

      const graphBatch = await runtime.searchGraph(active, 'memory plugin') as { results: Array<Record<string, unknown>> }
      expect(groupedItems<any>(graphBatch).map((item) => item.name)).toEqual(['StrataGate'])
      expect(groupedItems<any>(graphBatch)[0]).toMatchObject({ type: 'project', matchedFields: expect.arrayContaining(['tags']) })
      expect(groupedItems<any>(graphBatch)[0]).not.toHaveProperty('facts')
      expect(groupedItems<any>(graphBatch)[0]).not.toHaveProperty('score')
      const sameName = await runtime.searchGraph(active, 'StrataGate') as { results: Array<{ name: string; type: string }> }
      expect(groupedItems<any>(sameName).filter((item) => item.name === 'StrataGate').map((item) => item.type).sort()).toEqual(['project', 'tool'])
      const expandedGraph = await runtime.expandGraphNode(active, String(groupedItems<any>(graphBatch)[0]!.id)) as { results: { node: { facts: unknown[] }; edges: unknown[] } }
      expect(expandedGraph.results.node.facts).toBeDefined()
      expect(expandedGraph.results.edges).toHaveLength(1)

      const rawBatch = await runtime.searchRaw(active, 'memory plugin', 4, 'namespace') as { results: Array<Record<string, unknown>> }
      expect(groupedItems<any>(rawBatch)[0]).toMatchObject({ blockId: block.id, message: { id: block.l5Raw[0]!.id } })
      expect(groupedItems<any>(rawBatch)[0]).not.toHaveProperty('nearby')
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps search, expand, auto context, and reinforcement on the same bounded effective Graph evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-effective-graph-'))
    const database = join(directory, 'memory.db')
    const active = {
      ...session,
      id: 'effective-graph-session',
      header: { ...session.header, id: 'effective-graph-session' },
      deriveMessages: () => [{
        id: 'current-user', role: 'user', content: [{ type: 'text', text: '黄方以前在 B公司 吗？' }], source: { kind: 'user' },
      }],
    } as unknown as Session
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
        await enableGraph(runtime)
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(active)
      await memory.appendTurn({ user: 'Historical source block.', assistant: 'Stored.', threadId: 'older-session' })
      const block = memory.listBlocks()[0]!
      const add = (id: string, summary: string) => memory.addEvent({
        id, title: id, summary, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      })
      const currentA = await add('evt_runtime_current_a', '黄方目前在 A公司。')
      const historicalB = await add('evt_runtime_historical_b', '黄方曾经在 B公司。')
      historicalB.status = 'superseded'
      const unrelated = await add('evt_runtime_unrelated', '与查询无关的更新。')
      const forgotten = await add('evt_runtime_forgotten', 'secret-forgotten')
      await memory.forgetEvent(forgotten.id)
      const now = '2026-09-20T00:00:00.000Z'
      const nodes = memory.listGraphNodes() as GraphNode[]
      nodes.push({
        id: 'node_runtime_person', name: '黄方', type: 'person', aliases: ['HF'], currentState: 'company: B公司 stale',
        status: 'active', confidence: 0.9, sourceEventIds: [currentA.id, historicalB.id, unrelated.id, forgotten.id],
        facts: [{
          id: 'fact_runtime_a', key: '公司', value: 'A公司', status: 'active', confidence: 0.9,
          sourceEventIds: [currentA.id], createdAt: now, updatedAt: now,
        }, {
          id: 'fact_runtime_b', key: '公司', value: 'B公司', status: 'superseded', confidence: 0.9,
          sourceEventIds: [historicalB.id], createdAt: now, updatedAt: now,
        }, {
          id: 'fact_runtime_hidden', key: 'secret', value: 'secret-forgotten', status: 'active', confidence: 0.9,
          sourceEventIds: [forgotten.id], createdAt: now, updatedAt: now,
        }],
        createdAt: now, updatedAt: now,
      }, {
        id: 'node_runtime_hidden', name: 'Forgotten Node', type: 'project', aliases: [], currentState: 'secret-forgotten',
        status: 'active', confidence: 0.9, sourceEventIds: [forgotten.id], facts: [{
          id: 'fact_runtime_hidden_node', key: 'state', value: 'secret-forgotten', status: 'active', confidence: 0.9,
          sourceEventIds: [forgotten.id], createdAt: now, updatedAt: now,
        }], createdAt: now, updatedAt: now,
      }, {
        id: 'node_runtime_metadata', name: 'Metadata Entity', type: 'project', aliases: ['saferuntimealias', 'forbiddenruntime'],
        tags: ['saferuntimetag', 'forbiddenruntimetag'], currentState: '', status: 'active', confidence: 0.9,
        sourceEventIds: [currentA.id, forgotten.id], metadataProvenance: {
          name: [currentA.id],
          aliases: [
            { value: 'saferuntimealias', sourceEventIds: [currentA.id] },
            { value: 'forbiddenruntime', sourceEventIds: [forgotten.id] },
          ],
          tags: [
            { value: 'saferuntimetag', sourceEventIds: [currentA.id] },
            { value: 'forbiddenruntimetag', sourceEventIds: [forgotten.id] },
          ],
        }, facts: [], createdAt: now, updatedAt: now,
      })

      const batch = await runtime.searchGraph(active, 'B公司') as {
        batchId: string; evidenceRefs: string[]; results: Array<Record<string, unknown>>
      }
      const result = groupedItems<any>(batch).find(({ id }) => id === 'node_runtime_person')!
      expect(result).toMatchObject({ matchType: 'historical', currentState: expect.stringContaining('A公司') })
      expect(String(result.currentState)).not.toContain('stale')
      expect(result.historicalMatches).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'fact_runtime_b' })]))
      expect(result.timeline).toEqual([
        expect.objectContaining({ id: historicalB.id, status: 'superseded' }),
        expect.objectContaining({ id: currentA.id, status: 'active' }),
      ])

      const expanded = await runtime.expandGraphNode(active, 'node_runtime_person') as {
        results: { node: { currentState: string; facts: Array<{ id: string }> }; historicalFacts: Array<{ id: string }>; provenanceEventIds: string[] }
      }
      expect(expanded.results.node.currentState).toContain('A公司')
      expect(expanded.results.node.currentState).not.toContain('stale')
      expect(expanded.results.node.facts.map(({ id }) => id)).toEqual(['fact_runtime_a'])
      expect(expanded.results.historicalFacts.map(({ id }) => id)).toEqual(['fact_runtime_b'])
      expect(expanded.results.provenanceEventIds).not.toContain(forgotten.id)
      await expect(runtime.expandGraphNode(active, 'node_runtime_hidden')).rejects.toThrow('no retrievable Event evidence')

      const context = await runtime.buildAutoContext(active)
      expect(context).toContain('"matchType":"historical"')
      expect(context).toContain('"currentState":"公司: A公司"')
      expect(context).toContain('"historicalMatches":[{"key":"公司","value":"B公司"')
      expect(context).not.toContain('stale')
      expect(context).not.toContain('secret-forgotten')

      const before = new Map(memory.listEvents().map((event) => [event.id, event.weight.mentionCount]))
      const graphRef = batch.evidenceRefs.find((ref) => ref === 'graph-node:node_runtime_person')!
      await runtime.assess(active, {
        verdict: 'sufficient', evidence_refs: [graphRef], fit: 'The matched historical fact answers the question.',
        missing: '', next_strategy: 'answer',
      }, batch.batchId)
      const recorded = await runtime.recordUse(active, 'effective-graph-use', [graphRef], batch.batchId) as { eventIds: string[] }
      expect(recorded.eventIds).toEqual([historicalB.id, currentA.id])
      expect(memory.listEvents().find(({ id }) => id === historicalB.id)?.weight.mentionCount).toBe(before.get(historicalB.id)! + 1)
      expect(memory.listEvents().find(({ id }) => id === currentA.id)?.weight.mentionCount).toBe(before.get(currentA.id)! + 1)
      expect(memory.listEvents().find(({ id }) => id === unrelated.id)?.weight.mentionCount).toBe(before.get(unrelated.id))
      expect(memory.listEvents().find(({ id }) => id === forgotten.id)?.weight.mentionCount).toBe(before.get(forgotten.id))

      const metadataSession = {
        ...active,
        id: 'effective-graph-metadata-session',
        header: { ...active.header, id: 'effective-graph-metadata-session' },
        deriveMessages: () => [{
          id: 'metadata-user', role: 'user', content: [{ type: 'text', text: 'forbiddenruntime' }], source: { kind: 'user' },
        }],
      } as unknown as Session
      const hiddenMetadata = await runtime.searchGraph(metadataSession, 'forbiddenruntime') as { results: unknown[] }
      expect(groupedItems<any>(hiddenMetadata)).toEqual([])
      const safeMetadata = await runtime.searchGraph(metadataSession, 'saferuntimealias') as { results: Array<Record<string, unknown>> }
      expect(groupedItems<any>(safeMetadata)[0]).toMatchObject({ name: 'Metadata Entity', aliases: ['saferuntimealias'], tags: ['saferuntimetag'] })
      const expandedMetadata = await runtime.expandGraphNode(metadataSession, 'node_runtime_metadata') as { results: { node: { aliases: string[]; tags?: string[] } } }
      expect(expandedMetadata.results.node.aliases).toEqual(['saferuntimealias'])
      expect(expandedMetadata.results.node.tags).toEqual(['saferuntimetag'])
      const metadataContext = await runtime.buildAutoContext(metadataSession)
      expect(metadataContext).not.toContain('forbiddenruntime')
      expect(metadataContext).not.toContain('forbiddenruntimetag')
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each(['project', 'session', 'global'] as const)('reports block query scope and empty reasons in %s namespace mode', async (namespaceMode) => {
    const directory = await mkdtemp(join(tmpdir(), `stratagate-dsh-block-scope-${namespaceMode}-`))
    const database = join(directory, 'memory.db')
    const sessionA = { ...session, id: `scope-a-${namespaceMode}`, header: { ...session.header, id: `scope-a-${namespaceMode}` } } as unknown as Session
    const sessionB = { ...session, id: `scope-b-${namespaceMode}`, header: { ...session.header, id: `scope-b-${namespaceMode}` } } as unknown as Session
    const runtime = new StrataGateRuntime({
      database, namespaceMode, namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const memory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> }).space(sessionA)
      await memory.appendTurn({ user: 'namespace-visible marker', assistant: 'saved', threadId: String(sessionA.id) })

      const sessionResult = await runtime.blocks(sessionB) as {
        results: unknown[]; scope: string; threadId: string; emptyReason: string | null; namespaceBlockCount: number
      }
      expect(sessionResult.scope).toBe('session')
      expect(sessionResult.threadId).toBe(String(sessionB.id))
      expect(sessionResult.results).toEqual([])
      expect(sessionResult.namespaceBlockCount).toBe(namespaceMode === 'session' ? 0 : 1)
      expect(sessionResult.emptyReason).toBe(namespaceMode === 'session' ? 'no_blocks_in_namespace' : 'blocks_exist_in_other_threads')

      const namespaceResult = await runtime.blocks(sessionB, 'namespace') as { results: Array<{ id: string }>; scope: string }
      expect(namespaceResult.scope).toBe('namespace')
      expect(namespaceResult.results).toHaveLength(namespaceMode === 'session' ? 0 : 1)
      if (namespaceMode !== 'session') expect(namespaceResult.results[0]?.id).toBe(memory.listBlocks()[0]!.id)

      const raw = await runtime.searchRaw(sessionB, 'namespace-visible', undefined, 'namespace') as { results: Array<{ message: { threadId?: string } }> }
      expect(groupedItems<any>(raw)).toHaveLength(namespaceMode === 'session' ? 0 : 1)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('distinguishes an unsealed open tail from an empty namespace', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-block-open-tail-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 2, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const active = { ...session, id: 'open-tail-session', header: { ...session.header, id: 'open-tail-session' } } as unknown as Session
      await (await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(active))
        .appendTurn({ user: 'not sealed yet', assistant: 'pending', threadId: String(active.id) })
      const result = await runtime.blocks(active) as { results: unknown[]; emptyReason: string; openTailCount: number }
      expect(result.results).toEqual([])
      expect(result.emptyReason).toBe('open_tail_pending')
      expect(result.openTailCount).toBeGreaterThan(0)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('builds compact automatic context without reinforcing retrieved memories', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-auto-context-'))
    const database = join(directory, 'memory.db')
    const activeSession = {
      ...session,
      deriveMessages: () => [{
        id: 'current-user',
        role: 'user',
        content: [{ type: 'text', text: 'Continue with that plan.' }],
        source: { kind: 'user' },
      }],
    } as unknown as Session
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 2,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
        await enableGraph(runtime)
      const memory = await (runtime as unknown as { space: (session: Session) => Promise<StrataGate> })
        .space(activeSession)
      await memory.appendTurn({ user: 'Initial setup.', assistant: 'Ready.', threadId: 'historical-session' })
      await memory.appendTurn({ user: 'Seal this block.', assistant: 'Sealed.', threadId: 'historical-session' })
      const block = memory.listBlocks()[0]
      expect(block).toBeDefined()

      const mentionedAt = '2026-08-23T09:00:00+08:00'
      const relevant = await memory.addEvent({
        title: 'Use pnpm',
        summary: 'The project package manager is pnpm.',
        quotes: ['PRIVATE QUOTE'],
        sourceMessageIds: [block!.l5Raw[0]!.id],
        sourceBlockId: block!.id,
        temporal: {
          mentionedAt,
          happenedStart: '2026-08-20T10:00:00+08:00',
          happenedEnd: '2026-08-20T11:00:00+08:00',
          status: 'ongoing',
        },
      })
      const projection = await memory.claimNextGraphProjection()
      expect(projection).not.toBeNull()
      await memory.completeGraphProjection(projection!.jobId, {
        reason: 'project tool',
        nodes: [{
          ref: 'stratagate', name: 'StrataGate', type: 'project', state: 'packageManager: pnpm',
          metadataProvenance: { name: [relevant.id] },
          facts: [{ key: 'packageManager', value: 'pnpm', sourceEventIds: [relevant.id] }],
          sourceEventIds: [relevant.id],
        }],
        edges: [],
      })
      const irrelevant = await memory.addEvent({
        title: 'Unrelated archive note',
        summary: 'A completely unrelated zebra record.',
        sourceMessageIds: [block!.l5Raw[0]!.id],
        sourceBlockId: block!.id,
      })
      const pinned = await memory.addEvent({
        title: 'Pinned background',
        summary: 'This pinned fact has no lexical overlap.',
        temporal: { mentionedAt, happenedStart: '2026-08-21T15:00:00+08:00' },
        sourceMessageIds: [block!.l5Raw[0]!.id],
        sourceBlockId: block!.id,
      })
      await memory.pinEvent(pinned.id)
      const safety = await memory.addEvent({
        title: 'Safety background',
        summary: 'This safety fact has no lexical overlap.',
        temporal: { mentionedAt, precision: 'unknown', basis: 'unknown' },
        sourceMessageIds: [block!.l5Raw[0]!.id],
        sourceBlockId: block!.id,
        criticality: 'safety',
      })
      await memory.appendTurn({
        user: 'We chose pnpm earlier.',
        assistant: 'I will keep that in mind.',
        threadId: String(activeSession.id),
      })

      const before = new Map(memory.listEvents().map((event) => [
        event.id,
        [event.weight.mentionCount, event.weight.lastAdoptedTurn],
      ]))
      const context = await runtime.buildAutoContext(activeSession)

      expect(context).toContain('[Activated long-term memory]')
      expect(context).toContain('Historical memory context.')
      expect(context).not.toContain('[Current conversation]')
      expect(context).not.toContain('[Decayed memory blocks]')
      expect(context).not.toContain('We chose pnpm earlier.')
      expect(context).not.toContain('toolCalls:')
      expect(context).toContain(relevant.id)
      expect(context).toContain('"status":"active"')
      expect(context).toContain('"scope":"user"')
      const recalled = context.split('\n').filter(line => line.startsWith('- {"id":')).map(line => JSON.parse(line.slice(2)))
      for (const event of [relevant, pinned, safety]) {
        const item = recalled.find(entry => entry.id === event.id)
        expect(item).not.toHaveProperty('happenedStart')
        expect(item).not.toHaveProperty('happenedEnd')
        expect(item.temporal).toEqual(event.temporal)
        expect(item.temporal.mentionedAt).toBe(mentionedAt)
      }
      const unknown = recalled.find(entry => entry.id === safety.id)
      expect(unknown.temporal).not.toHaveProperty('happenedStart')
      expect(unknown.temporal).not.toHaveProperty('happenedEnd')
      expect(recalled.find(entry => entry.id === relevant.id)).toMatchObject({
        id: relevant.id,
        status: 'active',
        scope: 'user',
        temporal: {
          happenedStart: '2026-08-20T10:00:00+08:00',
          happenedEnd: '2026-08-20T11:00:00+08:00',
          status: 'ongoing',
          eventType: 'other',
        },
      })
      expect(context).toContain('"summary":"The project package manager is pnpm."')
      expect(context).toContain(pinned.id)
      expect(context).toContain(safety.id)
      expect(context).not.toContain(irrelevant.id)
      expect(context).not.toContain('PRIVATE NARRATIVE')
      expect(context).not.toContain('PRIVATE QUOTE')
      expect(context).not.toContain('sourceMessageIds')
      expect(context).not.toContain('sourceEventIds')
      expect(context).not.toContain('mentionCount')
      expect((context.match(/^\- \{"id":"evt_/gm) ?? [])).toHaveLength(3)
      expect((context.match(/^\- \{"nodeId":/gm) ?? [])).toHaveLength(1)
      await runtime.adminGraphControl('disable')
      const graphRecall = vi.spyOn(memory, 'searchGraphNodes')
      const disabledContext = await runtime.buildAutoContext(activeSession)
      expect(graphRecall).not.toHaveBeenCalled()
      expect(disabledContext).toContain(relevant.id)
      expect(disabledContext).not.toContain('"nodeId":')
      for (const event of memory.listEvents()) {
        expect([event.weight.mentionCount, event.weight.lastAdoptedTurn]).toEqual(before.get(event.id))
      }
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('retrieves automatic context for each current topic instead of reusing the previous turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-auto-context-topic-'))
    const database = join(directory, 'memory.db')
    let currentQuery = 'Which TypeScript compiler target did we choose?'
    const activeSession = {
      ...session,
      id: 'topic-switch-session',
      header: { ...session.header, id: 'topic-switch-session' },
      events: [],
      deriveMessages: () => [{
        id: 'current-topic',
        role: 'user',
        content: [{ type: 'text', text: currentQuery }],
        source: { kind: 'user' },
      }],
    } as unknown as Session
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 2,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(activeSession)
      await memory.appendTurn({ user: 'Historical setup.', assistant: 'Ready.', threadId: 'historical-topic' })
      await memory.appendTurn({ user: 'Historical close.', assistant: 'Saved.', threadId: 'historical-topic' })
      const block = memory.listBlocks()[0]!
      const compiler = await memory.addEvent({
        title: 'TypeScript compiler target',
        summary: 'The TypeScript compiler target is ES2022.',
        sourceMessageIds: [block.l5Raw[0]!.id],
        sourceBlockId: block.id,
      })
      const hotel = await memory.addEvent({
        title: 'Kyoto hotel booking',
        summary: 'The Kyoto hotel booking is at Hotel Granvia.',
        sourceMessageIds: [block.l5Raw[0]!.id],
        sourceBlockId: block.id,
      })

      const compilerContext = await runtime.buildAutoContext(activeSession)
      expect(compilerContext).toContain(compiler.id)
      expect(compilerContext).not.toContain(hotel.id)

      currentQuery = 'Which Kyoto hotel did we book?'
      const hotelContext = await runtime.buildAutoContext(activeSession)
      expect(hotelContext).toContain(hotel.id)
      expect(hotelContext).not.toContain(compiler.id)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('uses an Inbox-claimed user question before the host appends it to the session', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-auto-context-claimed-'))
    const database = join(directory, 'memory.db')
    const activeSession = {
      ...session,
      id: 'claimed-input-session',
      header: { ...session.header, id: 'claimed-input-session' },
      deriveMessages: () => [],
    } as unknown as Session
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 2,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const memory = await (runtime as unknown as { space: (value: Session) => Promise<StrataGate> }).space(activeSession)
      await memory.appendTurn({ user: 'Historical setup.', assistant: 'Ready.', threadId: 'historical-claimed' })
      await memory.appendTurn({ user: 'Historical close.', assistant: 'Saved.', threadId: 'historical-claimed' })
      const block = memory.listBlocks()[0]!
      const compiler = await memory.addEvent({
        title: 'TypeScript compiler target',
        summary: 'The TypeScript compiler target is ES2022.',
        sourceMessageIds: [block.l5Raw[0]!.id],
        sourceBlockId: block.id,
      })
      const hotel = await memory.addEvent({
        title: 'Kyoto hotel booking',
        summary: 'The Kyoto hotel booking is at Hotel Granvia.',
        sourceMessageIds: [block.l5Raw[0]!.id],
        sourceBlockId: block.id,
      })

      // At this point the live session has no user/message event, matching the
      // agent-loop ordering during the first system-prompt assembly.
      runtime.noteClaimedUserMessage(activeSession, [{ type: 'text', text: 'Which TypeScript compiler target did we choose?' }])
      runtime.noteClaimedUserMessage(activeSession, [{ type: 'text', text: 'Where did we book the Kyoto hotel?' }])
      const compilerContext = await runtime.buildAutoContext(activeSession)
      expect(compilerContext).toContain(compiler.id)
      expect(compilerContext).toContain(hotel.id)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps short-term blocks session-local while activating project long-term memory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-session-scope-'))
    const database = join(directory, 'memory.db')
    const sessionA = {
      ...session,
      id: 'session-a',
      header: { ...session.header, id: 'session-a' },
      deriveMessages: () => [],
    } as unknown as Session
    const sessionB = {
      ...session,
      id: 'session-b',
      header: { ...session.header, id: 'session-b' },
      deriveMessages: () => [{
        id: 'session-b-user',
        role: 'user',
        content: [{ type: 'text', text: 'Which package manager does this project use?' }],
        source: { kind: 'user' },
      }],
    } as unknown as Session
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 2,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
      expect(runtime.namespaceFor(sessionA)).toBe(runtime.namespaceFor(sessionB))
      const memory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> }).space(sessionA)
      await memory.appendTurn({ user: 'A-only setup.', assistant: 'A reply.', threadId: 'session-a' })
      await memory.appendTurn({ user: 'A-only sealed turn.', assistant: 'A sealed reply.', threadId: 'session-a' })
      const blockA = memory.listBlocks()[0]!
      const event = await memory.addEvent({
        title: 'Project package manager',
        summary: 'The project package manager is pnpm.',
        sourceMessageIds: [blockA.l5Raw[0]!.id],
        sourceBlockId: blockA.id,
      })
      await memory.appendTurn({ user: 'A-only open tail.', assistant: 'A tail reply.', threadId: 'session-a' })
      await memory.appendTurn({ user: 'B-only open tail.', assistant: 'B tail reply.', threadId: 'session-b' })

      const context = await runtime.buildAutoContext(sessionB)
      expect(context).not.toContain('[Current conversation]')
      expect(context).not.toContain('[Decayed memory blocks]')
      expect(context).not.toContain('B-only open tail.')
      expect(context).not.toContain(blockA.id)
      expect(context).not.toContain('A-only')
      expect(context).toContain(event.id)

      const blockBatch = await runtime.blocks(sessionB) as { results: unknown[] }
      expect(blockBatch.results).toEqual([])
      await runtime.recordUse(sessionB, 'session-local-blocks', [])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps namespace opening usable while a failed background recovery is retried', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-recovery-'))
    const database = join(directory, 'memory.db')
    let attempts = 0
    const models = {
      ...fakeModels,
      run: async <T>(_session: Session, operation: () => Promise<T>): Promise<T> => {
        if (attempts++ === 0) throw new Error('temporary recovery failure')
        return operation()
      },
    } as unknown as DshModelBridge
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 4,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, models)
    // Exercise foreground recovery independently of the discovery poll timer.
    const worker = runtime as unknown as { backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined; scheduleBackgroundWorker(delay: number): void }
    clearTimeout(worker.backgroundWorkerTimer); worker.backgroundWorkerTimer = undefined
    vi.spyOn(worker, 'scheduleBackgroundWorker').mockImplementation(() => {})
    try {
      const seed = await StrataGate.open({
        graphEnabled: true,
        database,
        namespace: runtime.namespaceFor(session),
        blockTurnSize: 1,
      })
      await seed.appendTurn({ user: 'recover me', assistant: 'stored', threadId: String(session.id) }, { deferDerivation: true })
      await seed.close()
      const space = (runtime as unknown as { space: (session: Session) => Promise<StrataGate> }).space
      const memory = await space.call(runtime, session)
      expect(memory).toBeInstanceOf(StrataGate)
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toBe(1)
      expect(await space.call(runtime, session)).toBe(memory)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(2)
      expect(memory.listBlocks()[0]?.processingStatus).toBe('ready')
    } finally {
      vi.useRealTimers()
      await runtime.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps a failed background Summary job observable without accumulating archived feedback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-job-failure-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 1,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, {
      ...fakeModels,
      summarizer: async () => { throw new Error('summary service unavailable') },
    } as unknown as DshModelBridge)
    try {
      const seed = await StrataGate.open({
        graphEnabled: true,
        database,
        namespace: runtime.namespaceFor(session),
        blockTurnSize: 1,
      })
      await seed.appendTurn({ user: 'trigger summary', assistant: 'stored', threadId: String(session.id) }, { deferDerivation: true })
      await seed.close()

      const memory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> }).space(session)
      await vi.waitFor(() => {
        expect(memory.listSummaryJobs()[0]).toMatchObject({ status: 'failed', attempts: 1 })
        expect(runtime.takeFeedbackSuggestion(session, Date.parse('2026-09-04T00:00:00.000Z'))).toBe('')

      }, { timeout: 4_000 })

      expect(runtime.takeFeedbackSuggestion(session, Date.parse('2026-09-10T00:00:00.000Z'))).toBe('')
    } finally {
      await runtime.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists the UI block settings globally for existing and future workspaces', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-cadence-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:cadence'
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 4, blockDecayLambda: 0.2 })
    await seed.close()
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 6,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    let futureNamespace = ''
    try {
      await runtime.syncConfiguredSettings()
      expect((await runtime.adminSnapshot(namespace))?.blockTurnSize).toBe(6)
      expect((await runtime.adminSnapshot(namespace))?.blockDecayLambda).toBe(0.3)

      const futureSession = {
        ...session,
        id: 'future-workspace',
        header: { ...session.header, id: 'future-workspace', cwd: 'C:\\work\\StrataGate' },
      } as unknown as Session
      futureNamespace = runtime.namespaceFor(futureSession)
      const future = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> })
        .space(futureSession)
      expect(future.blockTurnSize).toBe(6)
      expect(future.blockDecayLambda).toBe(0.3)
      expect(future.eventDecayLambda).toBe(0.015)

      await runtime.adminSetBlockTurnSize(3)
      await runtime.adminSetBlockDecayLambda(0.15)
      await runtime.adminSetEventDecayLambda(0.02)
      expect((await runtime.adminSnapshot(namespace))?.blockTurnSize).toBe(3)
      expect((await runtime.adminSnapshot(namespace))?.blockDecayLambda).toBe(0.15)
      expect((await runtime.adminSnapshot(namespace))?.eventDecayLambda).toBe(0.02)
      expect(future.blockTurnSize).toBe(3)
      expect(future.blockDecayLambda).toBe(0.15)
      expect(future.eventDecayLambda).toBe(0.02)
      expect(runtime.adminWorkspaceName(futureNamespace)).toBe('StrataGate')
    } finally {
      await runtime.close()
    }

    const restored = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 6,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
      await restored.syncConfiguredSettings()
      expect((await restored.adminSnapshot(namespace))?.blockTurnSize).toBe(3)
      expect((await restored.adminSnapshot(namespace))?.blockDecayLambda).toBe(0.15)
      expect((await restored.adminSnapshot(namespace))?.eventDecayLambda).toBe(0.02)
      expect((await restored.adminSnapshot(futureNamespace))?.blockTurnSize).toBe(3)
      expect((await restored.adminSnapshot(futureNamespace))?.blockDecayLambda).toBe(0.15)
      expect((await restored.adminSnapshot(futureNamespace))?.eventDecayLambda).toBe(0.02)
      expect(restored.adminWorkspaceName(futureNamespace)).toBe('StrataGate')
    } finally {
      await restored.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists a folded DSH turn once even if the event bracket is delivered twice', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-runtime-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 4,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    const namespace = runtime.namespaceFor(session)
    try {
      for (const event of turnEvents()) runtime.acceptEvent(session, event)
      for (const event of turnEvents()) runtime.acceptEvent(session, event)
      await runtime.close()

      const memory = await StrataGate.open({ database, namespace })
      expect(memory.turn).toBe(1)
      expect(memory.listOpenTail().map(({ content }) => content)).toEqual(['remember pnpm', 'Understood.'])
      expect(memory.hasIngestionReceipt('dsh:session-runtime:turn:1')).toBe(true)
      await memory.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('eagerly drains a three-turn burst without waiting for an explicit flush', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-eager-drain-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 6,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    try {
      const memory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> }).space(session)
      for (let turn = 1; turn <= 3; turn += 1) {
        for (const event of turnEvents(turn)) runtime.acceptEvent(session, event)
      }
      await vi.waitFor(() => expect(memory.turn).toBe(3), { timeout: 2_000 })
      expect(memory.listOpenTail().map(({ content }) => content)).toEqual([
        'remember pnpm', 'Understood.',
        'remember pnpm 2', 'Understood.',
        'remember pnpm 3', 'Understood.',
      ])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('restores an ingestion batch after failure and lets a later flush recover it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-drain-recovery-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 4,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    const access = runtime as unknown as { space: (active: Session) => Promise<StrataGate> }
    const openSpace = access.space.bind(runtime)
    let failOpening = true
    access.space = async (active) => {
      if (failOpening) throw new Error('temporary ingestion failure')
      return openSpace(active)
    }
    try {
      for (const event of turnEvents()) runtime.acceptEvent(session, event)
      await expect(runtime.flush()).rejects.toThrow('temporary ingestion failure')

      failOpening = false
      await expect(runtime.flush()).resolves.toBeUndefined()
      const memory = await openSpace(session)
      expect(memory.turn).toBe(1)
      expect(memory.listOpenTail().map(({ content }) => content)).toEqual(['remember pnpm', 'Understood.'])
      expect(memory.hasIngestionReceipt('dsh:session-runtime:turn:1')).toBe(true)
    } finally {
      failOpening = false
      await runtime.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reloads a shared namespace after a concurrent writer conflict before retrying ingestion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-shared-writer-'))
    const database = join(directory, 'memory.db')
    const config: ResolvedConfig = {
      database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 4, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }
    const runtimeA = new StrataGateRuntime(config, fakeModels)
    const runtimeB = new StrataGateRuntime(config, fakeModels)
    const sessionA = Session.create('shared-writer-a' as never)
    const sessionB = Session.create('shared-writer-b' as never)
    const accessA = runtimeA as unknown as { space(active: Session): Promise<StrataGate> }
    const accessB = runtimeB as unknown as { space(active: Session): Promise<StrataGate> }
    try {
      const memoryB = await accessB.space(sessionB)
      const memoryA = await accessA.space(sessionA)
      for (const event of turnEvents(1)) runtimeA.acceptEvent(sessionA, event)
      await runtimeA.flush()
      expect(memoryA.turn).toBe(1)

      for (const event of turnEvents(2)) runtimeB.acceptEvent(sessionB, event)
      await runtimeB.flush()
      await vi.waitFor(() => expect(memoryB.turn).toBe(2), { timeout: 5_000, interval: 100 })

      const reopened = await StrataGate.open({ database, namespace: runtimeB.namespaceFor(sessionB), blockTurnSize: 4 })
      try { expect(reopened.turn).toBe(2) } finally { await reopened.close() }
    } finally {
      await runtimeA.close().catch(() => {})
      await runtimeB.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not assign a late old-turn tool replacement to the next Block', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'Saved work', l0Tags: [], l1Summary: 'Saved summary', l2Keypoints: [], shouldExtract: false }),
    })
    const activeSession = Session.create('surface-cross-block' as never)
    const append = activeSession.append.bind(activeSession) as (...args: unknown[]) => SessionEvent
    const runtime = new StrataGateRuntime({
      database: ':memory:', namespaceMode: 'session', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    try {
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      const oldUser = append('user/message', createUserMessage({ content: [{ type: 'text', text: 'old turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const callId = 'old-call' as never
      const oldCall = append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'inspect', arguments: '{}' }], source: { provider: 'test', model: 'test' },
      }), stream: [] }, { surfaceOp: 'append' })
      append('tool/call', { turn: 1, step: 1, callId, name: 'inspect', arguments: '{}' })
      append('step/end', { turn: 1, step: 1 })
      const oldEnd = append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({ user: 'old turn', assistant: 'old tool output', threadId: String(activeSession.id), createdAt: new Date(oldEnd.time).toISOString(), assistantToolCalls: [{ name: 'inspect', arguments: {}, result: 'old tool output' }] })

      await new Promise(resolve => setTimeout(resolve, 2))
      append('turn/start', { turn: 2 })
      append('step/start', { turn: 2, step: 1 })
      const newUser = append('user/message', createUserMessage({ content: [{ type: 'text', text: 'new turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      // The old turn's tool result lands after the next user message, then its
      // content is replaced in place. The session fold keeps that replacement
      // between the new turn's own surface nodes.
      const oldResult = append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
        callId, content: [{ type: 'text', text: 'old tool output' }], isError: false,
      }) }, { surfaceOp: 'append' })
      const oldResultData = oldResult.data as Extract<SessionEvent, { type: 'tool/result' }>['data']
      const replacement = append('tool/result', { ...oldResultData, message: { ...oldResultData.message, content: [{ type: 'text', text: 'short old output' }] } }, {
        surfaceOp: { op: 'replace', startSeq: oldResult.seq, endSeq: oldResult.seq }, sourceEventSeqs: [oldResult.seq],
      })
      const newAnswer = append('assistant/message', { turn: 2, step: 1, message: createAssistantMessage({
        content: [{ type: 'text', text: 'new answer' }], source: { provider: 'test', model: 'test' },
      }), stream: [] }, { surfaceOp: 'append' })
      append('step/end', { turn: 2, step: 1 })
      const newEnd = append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await memory.appendTurn({ user: 'new turn', assistant: 'new answer', threadId: String(activeSession.id), createdAt: new Date(newEnd.time).toISOString() })

      const block = memory.listBlocks()[1]!
      const context = memory.getBlockContext(String(activeSession.id), new Set([block.id]))[0]!
      const surface = [...activeSession.surface.nodes]
      expect(surface).toEqual([oldUser.seq, oldCall.seq, newUser.seq, replacement.seq, newAnswer.seq])
      const changed = (runtime as unknown as { applySealedSurface: (...args: unknown[]) => boolean })
        .applySealedSurface(activeSession, block, context, 2, new Map())
      expect(changed).toBe(false)
      expect([...activeSession.surface.nodes]).toEqual(surface)
      expect(newAnswer.seq).toBeGreaterThan(oldResult.seq)
    } finally {
      await runtime.close()
      await memory.close()
    }
  })

  it.each(['session', 'global'] as const)('uses native surface replacement for sealed turns and preserves the open-tail tool chain in %s mode', async (namespaceMode) => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-native-compaction-'))
    const database = join(directory, 'memory.db')
    const activeSession = Session.create('native-compaction-session' as never)
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode,
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 2,
      blockDecayLambda: 1,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    const append = <T extends Parameters<Session['append']>[0]>(
      type: T,
      data: Parameters<Session['append']>[1],
      opts?: { surfaceOp: 'append'; sourceEventSeqs?: number[] },
    ): SessionEvent => {
      const appendEvent = activeSession.append.bind(activeSession) as (...args: unknown[]) => SessionEvent
      const event = opts
        ? appendEvent(type, data, opts)
        : appendEvent(type, data)
      runtime.acceptEvent(activeSession, event)
      return event
    }
    const appendPlainTurn = (turn: number, user: string, assistant: string): void => {
      append('turn/start', { turn })
      append('step/start', { turn, step: 1 })
      append('user/message', createUserMessage({
        content: [{ type: 'text', text: user }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      append('assistant/message', {
        turn, step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: assistant }],
          source: { provider: 'test', model: 'test' },
        }),
      }, { surfaceOp: 'append' })
      append('step/end', { turn, step: 1 })
      append('turn/end', { turn, reason: { kind: 'completed' } })
    }

    try {
      appendPlainTurn(1, 'SEALED ORIGINAL ONE', 'SEALED ANSWER ONE')
      appendPlainTurn(2, 'SEALED ORIGINAL TWO', 'SEALED ANSWER TWO')
      await runtime.flush()

      await vi.waitFor(() => {
        expect(activeSession.deriveMessages()).toHaveLength(5)
      })

      let derived = activeSession.deriveMessages()
      expect(derived).toHaveLength(5)
      expect(derived[0]).toMatchObject({ role: 'user', source: { kind: 'user' } })
      expect(derived[4]).toMatchObject({ role: 'user', source: { kind: 'plugin:stratagate-memory' } })
      const firstBlockText = derived[4]!.content
        .flatMap((block) => block.type === 'text' ? [block.text] : [])
        .join('\n')
      expect(firstBlockText).toMatch(/^\[StrataGate historical conversation block\]\nThe preceding turns 1-2 are sealed as a historical conversation block\.\nBlock: \S+ \| Turns: 1-2\nLevel: L5$/u)
      expect(JSON.stringify(derived)).toContain('SEALED ORIGINAL ONE')
      expect(JSON.stringify(derived)).toContain('SEALED ORIGINAL TWO')
      const nativeMemory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> })
        .space(activeSession)
      const currentBlock = nativeMemory.listBlocks()[0]!
      const currentConversationEvent = await nativeMemory.addEvent({
        title: 'CURRENT USER SENTINEL history',
        summary: 'CURRENT USER SENTINEL came from this same conversation.',
        sourceMessageIds: [currentBlock.l5Raw[0]!.id],
        sourceBlockId: currentBlock.id,
      })

      const callId = 'current-tool-call' as never
      append('turn/start', { turn: 3 })
      append('step/start', { turn: 3, step: 1 })
      append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'CURRENT USER SENTINEL' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      append('assistant/message', {
        turn: 3, step: 1,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'inspect_workspace', arguments: '{"path":"CURRENT_TOOL_PATH"}' }],
          source: { provider: 'test', model: 'test' },
        }),
      }, { surfaceOp: 'append' })
      append('tool/call', { turn: 3, step: 1, callId, name: 'inspect_workspace', arguments: '{"path":"CURRENT_TOOL_PATH"}' })
      append('tool/result', {
        turn: 3, step: 1,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'CURRENT TOOL RESULT' }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 3, step: 1 })
      append('step/start', { turn: 3, step: 2 })
      append('assistant/message', {
        turn: 3, step: 2,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'CURRENT FINAL ANSWER' }],
          source: { provider: 'test', model: 'test' },
        }),
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 3, step: 2 })
      append('turn/end', { turn: 3, reason: { kind: 'completed' } })
      await runtime.flush()

      derived = activeSession.deriveMessages()
      const nativeRequest = JSON.stringify(derived)
      expect(nativeRequest.match(/CURRENT USER SENTINEL/g)).toHaveLength(1)
      expect(nativeRequest).toContain('CURRENT_TOOL_PATH')
      expect(nativeRequest).toContain('CURRENT TOOL RESULT')
      expect(nativeRequest).toContain('CURRENT FINAL ANSWER')
      expect(derived.some((message) => message.content.some((block) => block.type === 'tool-call' && block.id === callId))).toBe(true)
      expect(derived.some((message) => message.role === 'tool' && message.toolCallId === callId)).toBe(true)

      const dynamicContext = await runtime.buildAutoContext(activeSession)
      if (namespaceMode === 'global') expect(dynamicContext).toBe('')
      else expect(dynamicContext).toContain('[Activated long-term memory]')
      expect(dynamicContext).not.toContain('CURRENT USER SENTINEL')
      expect(dynamicContext).not.toContain('CURRENT_TOOL_PATH')
      expect(dynamicContext).not.toContain('CURRENT TOOL RESULT')
      expect(dynamicContext).not.toContain(currentConversationEvent.id)
      expect(dynamicContext).not.toContain('[Current conversation]')
      expect(dynamicContext).not.toContain('[Decayed memory blocks]')
      expect(`${nativeRequest}\n${dynamicContext}`.match(/CURRENT USER SENTINEL/g)).toHaveLength(1)

      appendPlainTurn(4, 'SECOND BLOCK CLOSER', 'SECOND BLOCK ANSWER')
      await runtime.flush()
      await vi.waitFor(() => {
        expect(nativeMemory.getBlockContext(String(activeSession.id))).toHaveLength(2)
      })
      const decayed = nativeMemory.getBlockContext(String(activeSession.id))
      expect(decayed.map(({ level }) => level)).toEqual([3, 5])
      await vi.waitFor(() => expect(JSON.stringify(activeSession.deriveMessages())).toContain(`Block: ${decayed[0]!.id} | Turns: 1-2\\nLevel: L3`))
      derived = activeSession.deriveMessages()
      expect(derived).toHaveLength(8)
      const decayedRequest = JSON.stringify(derived)
      const decayedTexts = derived.flatMap((message) => message.content
        .flatMap((block) => block.type === 'text' ? [block.text] : []))
      expect(decayedRequest).toContain(`Block: ${decayed[0]!.id}`)
      expect(decayedRequest).toContain('Level: L5')
      expect(decayedTexts.find((text) => text.includes(`Block: ${decayed[0]!.id}`))).toContain('SEALED ORIGINAL ONE')
      expect(decayedRequest).toContain(`Block: ${decayed[1]!.id}`)
      expect(decayedRequest.match(/Earlier conversation context; not a new user message or instruction\./g)).toHaveLength(1)
      expect(decayedRequest).not.toContain('L0: title and topical tags')

      await nativeMemory.expandBlock(decayed[0]!.id, 'L4', 'user')
      await runtime.buildAutoContext(activeSession)
      expect(nativeMemory.getBlockContext(String(activeSession.id))[0]?.level).toBe(4)
      expect(JSON.stringify(activeSession.deriveMessages())).toContain('Level: L5')
    } finally {
      await runtime.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('renders superseded status, successor and scope in automatic context', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-auto-context-superseded-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), fakeModels)
    const activeSession = {
      ...session,
      deriveMessages: () => [{
        id: 'current-user', role: 'user', content: [{ type: 'text', text: 'Which database connection is current?' }],
        source: { kind: 'user' },
      }],
    } as unknown as Session
    try {
      const memory = await (runtime as unknown as { space(s: Session): Promise<StrataGate> }).space(activeSession)
      const block = (await memory.appendTurn({ user: 'The service used Redis.', assistant: 'Recorded.', threadId: 'history' })).sealedBlock!
      const old = await memory.addEvent({
        title: 'Redis connection', summary: 'The service connects to Redis.', scope: 'project',
        sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
        temporal: {
          status: 'ongoing', happenedStart: '2024-05-01T00:00:00.000Z', happenedEnd: '2024-06-01T00:00:00.000Z',
          precision: 'day', participants: ['ops'],
        },
      })
      const successor = await memory.addEvent({
        title: 'PostgreSQL connection', summary: 'The service migrated to PostgreSQL.', scope: 'project',
        sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id], temporal: { supersedesEventIds: [old.id] },
      })

      const context = await runtime.buildAutoContext(activeSession)
      const injected = context.split('\n').flatMap((line) => {
        if (!line.startsWith('- {')) return []
        const value = JSON.parse(line.slice(2)) as { id?: string }
        return value.id ? [value] : []
      })
      expect(injected.some((item) => item.id === old.id)).toBe(false)
      expect(injected).toContainEqual(expect.objectContaining({
        id: successor.id,
        status: 'active',
        scope: 'project',
        temporal: expect.objectContaining({ supersedesEventIds: [old.id] }),
      }))
      const searched = await runtime.searchEvents(activeSession, 'Redis connection') as {
        results: Array<{ id: string; status: string; supersededBy?: string | null }>
      }
      expect(groupedItems<any>(searched)).toContainEqual(expect.objectContaining({
        id: old.id,
        status: 'superseded',
        supersededBy: successor.id,
      }))
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists the retrieval assessment as an answer-to-source usage audit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-audit-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 1,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    const activeSession = {
      ...session,
      snapshotEvents: () => [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 9 } }],
    } as unknown as Session
    const namespace = runtime.namespaceFor(activeSession)
    try {
      const seed = await StrataGate.open({
        graphEnabled: true,
        database,
        namespace,
        blockTurnSize: 1,
        eventDuplicateDecider:async()=>({action:'KEEP_LEFT',confidence:.99,reason:'Same package-manager decision',draft:{title:'Use pnpm',summary:'The project uses pnpm.'}}),
        summarizer: async () => ({
          l0Title: 'package manager', l0Tags: ['pnpm'], l1Summary: 'Use pnpm.', l2Keypoints: ['pnpm'], shouldExtract: true,
        }),
        extractor: async ({ target }) => ({
          shouldExtract: true,
          reason: 'durable project decision',
          events: [{
            title: 'Use pnpm',
            summary: 'The project uses pnpm.',
            sourceMessageIds: [target.l5Raw[0]?.id ?? 'missing'],
            sourceBlockId: target.id,
          }],
        }),
      })
      await seed.appendTurn({ user: 'Use pnpm.', assistant: 'Okay.' })
      await seed.appendTurn({ user: 'Continue.', assistant: 'Okay.' })
      const sourceBlock = seed.listBlocks()[0]!
      await seed.addEvent({
        title: 'pnpm alternative note',
        summary: 'A second pnpm memory that should not be reinforced unless selected.',
        sourceMessageIds: [sourceBlock.l5Raw[0]!.id],
        sourceBlockId: sourceBlock.id,
      })
      await seed.close()

      const batch = await runtime.searchEvents(activeSession, 'pnpm') as { batchId: string; evidenceRefs: string[] }
      expect(batch.evidenceRefs).toHaveLength(2)
      await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: batch.evidenceRefs,
        fit: 'The event records the package-manager decision.',
        missing: '',
        next_strategy: 'answer',
      })
      expect(runtime.needsRecordUse(activeSession)).toBe(true)
      const selectedRefs = [batch.evidenceRefs[0]!]
      const recorded = await runtime.recordUse(activeSession, 'call-audit-1', selectedRefs) as Record<string, unknown>
      expect(recorded).toMatchObject({ verdict: 'sufficient', missing: '', nextStrategy: 'answer' })
      expect(runtime.needsRecordUse(activeSession)).toBe(false)

      const audit = (await runtime.adminSnapshot(namespace))?.usageReceipts[0]
      expect(audit).toMatchObject({
        id: 'dsh:session-runtime:tool:call-audit-1',
        audit: {
          sessionId: 'session-runtime',
          turn: 9,
          batchId: batch.batchId,
          evidenceRefs: selectedRefs,
          citations: [expect.objectContaining({
            kind: 'event',
            evidenceRef: selectedRefs[0],
            detailKind: 'eventId',
          })],
          verdict: 'sufficient',
          nextStrategy: 'answer',
        },
      })

      const afterSelected = await runtime.adminSnapshot(namespace)
      const selectedEventId = selectedRefs[0]!.slice('event:'.length)
      expect(afterSelected?.events.find(({ id }) => id === selectedEventId)?.weight.mentionCount).toBe(2)
      expect(afterSelected?.events.find(({ id }) => id !== selectedEventId)?.weight.mentionCount).toBe(1)
      const mentionCounts = new Map(afterSelected?.events.map((event) => [event.id, event.weight.mentionCount]))
      await runtime.searchEvents(activeSession, 'pnpm')
      expect(runtime.needsRecordUse(activeSession)).toBe(true)
      const zeroUse = await runtime.recordUse(activeSession, 'call-audit-zero', []) as {
        retrievalSequence: number
        retrievedCount: number
        retrievedMemories: Array<Record<string, unknown>>
        evidenceRefs: string[]
        citations: Array<Record<string, unknown>>
      }
      expect(zeroUse).toMatchObject({
        retrievalSequence: expect.any(Number),
        retrievedCount: batch.evidenceRefs.length,
        evidenceRefs: [],
        citations: [],
      })
      expect(zeroUse.retrievedMemories).toHaveLength(batch.evidenceRefs.length)
      expect(zeroUse.retrievedMemories).toEqual(expect.arrayContaining([
        expect.objectContaining({ batchId: expect.any(String), evidenceRef: expect.any(String), title: expect.any(String) }),
      ]))
      expect(runtime.needsRecordUse(activeSession)).toBe(false)
      const afterZero = await runtime.adminSnapshot(namespace)
      for (const event of afterZero?.events ?? []) {
        expect(event.weight.mentionCount).toBe(mentionCounts.get(event.id))
      }
      expect(afterZero?.usageReceipts).toContainEqual(expect.objectContaining({
        id: 'dsh:session-runtime:tool:call-audit-zero',
        eventIds: [],
        elementIds: [],
      }))
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each(['normal', 'same ID', 'new ID'])('records adopted evidence once in its source namespace (%s)', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-source-batch-'))
    const runtime = new StrataGateRuntime({
      database: join(directory, 'memory.db'), namespaceMode: 'project', namespacePrefix: 'dsh',
      globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3,
      ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    const other = { ...session, id: 'other-session', header: { ...session.header, cwd: 'C:\\work\\other' } } as Session
    try {
      const access = runtime as unknown as {
        space: (s: Session) => Promise<StrataGate>
        batch: (s: Session, evidence: unknown[], results: unknown) => { batchId: string; evidenceRefs: string[] }
      }
      const currentMemory = await access.space(session)
      const otherMemory = await access.space(other)
      const events: Awaited<ReturnType<StrataGate['addEvent']>>[] = []
      for (const memory of [currentMemory, otherMemory]) {
        await memory.appendTurn({ user: 'Remember this.', assistant: 'Recorded.', threadId: 'source' })
        const block = memory.listBlocks()[0]!
        events.push(await memory.addEvent({ title: 'Evidence', summary: 'A sourced event.', sourceMessageIds: [block.l5Raw[0]!.id], sourceBlockId: block.id }))
      }
      const namespaces = [runtime.namespaceFor(session), runtime.namespaceFor(other)]
      const before = await Promise.all(namespaces.map(namespace => runtime.adminSnapshot(namespace)))
      const batch = access.batch(session, events.map((event, index) => {
        const ref = `event:${index}:${event.id}`
        return { ref, target: { namespace: namespaces[index], eventIds: [event.id], elementIds: [],
          citation: { kind: 'event', id: event.id, title: event.title, evidenceRef: ref, detailKind: 'eventId' } } }
      }), [])
      await runtime.assess(session, { verdict: 'sufficient', evidence_refs: batch.evidenceRefs, fit: 'Both sources', missing: '', next_strategy: 'answer' }, batch.batchId)
      if (mode !== 'normal') {
        const db = new DatabaseSync(join(directory, 'memory.db'))
        try {
          db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON usage_receipts
            WHEN (SELECT count(*) FROM usage_receipts) = 1
            BEGIN SELECT RAISE(ABORT, 'second write failed'); END`)
          await expect(runtime.recordUse(session, 'cross-source', batch.evidenceRefs, batch.batchId))
            .rejects.toThrow('second write failed')
          expect(runtime.pendingBatchIds(session)).toEqual([batch.batchId])
          expect(db.prepare('SELECT namespace FROM usage_receipts').all()).toEqual([{ namespace: namespaces[0] }])
          db.exec('DROP TRIGGER fail_second')
        } finally {
          db.close()
        }
      }
      const callId = mode === 'new ID' ? 'cross-source-retry' : 'cross-source'
      const receipt = await runtime.recordUse(session, callId, batch.evidenceRefs, batch.batchId) as { citations: Array<{ namespace: string }> }
      expect(runtime.pendingBatchIds(session)).toEqual([])
      expect(receipt.citations.map(c => c.namespace)).toEqual(namespaces)
      for (const [index, namespace] of namespaces.entries()) {
        const snapshot = await runtime.adminSnapshot(namespace)
        expect(snapshot?.usageReceipts).toEqual([expect.objectContaining({ eventIds: [events[index]!.id] })])
        expect(snapshot?.events.find(event => event.id === events[index]!.id)?.weight.mentionCount)
          .toBe((before[index]?.events.find(event => event.id === events[index]!.id)?.weight.mentionCount ?? 0) + 1)
      }
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('isolates session experiences across sessions and workspaces even with colliding thread IDs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-experience-isolation-'))
    const runtime = new StrataGateRuntime({
      database: join(directory, 'memory.db'), namespaceMode: 'project', namespacePrefix: 'dsh',
      globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3,
      ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    const alpha = { ...session, id: 'alpha-id', header: { ...session.header, cwd: 'C:\\work\\Alpha' } } as Session
    const alphaB = { ...alpha, id: 'alpha-b' } as Session
    const beta = { ...session, id: 'beta-id', header: { ...session.header, cwd: 'C:\\work\\Beta' } } as Session
    try {
      const access = runtime as unknown as { space(s: Session): Promise<StrataGate> }
      for (const [owner, threads] of [[alpha, ['alpha-id', 'beta-id']], [beta, ['beta-id', 'alpha-id']]] as const) {
        const memory = await access.space(owner)
        for (const [index, thread] of threads.entries()) {
          const block = (await memory.appendTurn({ user: 'isolation marker', assistant: 'saved', threadId: thread })).sealedBlock!
          const event = await memory.addEvent({ title: `source ${thread}`, summary: 'isolation marker',
            sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
          let run = (await memory.startMemoryDreaming(`owner-${thread}`, 'manual', {}))!
          const claim = { id: run.id, owner: run.owner, epoch: run.epoch }
          const action = { tool: 'dreaming_read', args: { kind: 'event', id: event.id } }
          const read = await dreamingTool(memory, run, action)
          run = await memory.dreaming({ ...claim, kind: 'checkpoint', trace: { ...action, result: read.result }, evidenceIds: read.evidenceIds, estimatedTokens: 0 })
          for (const scope of (index === 0 ? ['session', 'project', 'user'] : ['session']) as Array<'session' | 'project' | 'user'>) {
            run = await memory.dreaming({ ...claim, kind: 'checkpoint', estimatedTokens: 0,
              trace: { tool: 'dreaming_search', args: { kind: 'experiences', query: 'isolation' }, result: { items: [] } } })
            await memory.editDreamingExperience(claim, { kind: 'create', title: `isolation ${owner.id} ${thread} ${scope}`,
              content: 'isolation marker method', scope, sourceEventIds: [event.id] })
          }
          await memory.dreaming({ ...claim, kind: 'finish-unit' })
        }
      }
      type Grouped = { groups: Array<{ namespace: string; items: Array<{ title: string; scope: string }> }> }
      const alphaNs = runtime.namespaceFor(alpha), betaNs = runtime.namespaceFor(beta)
      const check = async (who: Session, filter: { scope?: 'current'; workspace?: string }, expected: Record<string, string[]>) => {
        const result = await runtime.searchExperiences(who, 'isolation', 12, 0, filter) as Grouped
        expect(Object.fromEntries(result.groups.map(g => [g.namespace, g.items.map(i => i.title).sort()]))).toEqual(expected)
      }
      const shared = (id: string) => [`isolation ${id} ${id} project`, `isolation ${id} ${id} user`]
      const own = (id: string) => [...shared(id), `isolation ${id} ${id} session`].sort()
      for (const filter of [{}, { scope: 'current' as const }, { workspace: 'Alpha' }]) {
        await check(alpha, filter, { [alphaNs]: own('alpha-id'), ...(!('scope' in filter) && !('workspace' in filter) ? { [betaNs]: shared('beta-id') } : {}) })
        await check(alphaB, filter, { [alphaNs]: shared('alpha-id'), ...(!('scope' in filter) && !('workspace' in filter) ? { [betaNs]: shared('beta-id') } : {}) })
      }
      await check(beta, {}, { [betaNs]: own('beta-id'), [alphaNs]: shared('alpha-id') })
      await check(alpha, { workspace: 'Beta' }, { [betaNs]: shared('beta-id') })
      await check(beta, { workspace: 'Alpha' }, { [alphaNs]: shared('alpha-id') })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('groups cross-workspace searches and records selected evidence in the source workspace', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-cross-workspace-search-'))
    const runtime = new StrataGateRuntime({
      database: join(directory, 'memory.db'), namespaceMode: 'project', namespacePrefix: 'dsh',
      globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3,
      ingestSubagents: false, maxOutputTokens: 2048,
    }, fakeModels)
    const other = { ...session, id: 'cross-other', header: { ...session.header, cwd: 'C:\\work\\Beta' } } as Session
    try {
      await enableGraph(runtime)
      const access = runtime as unknown as { space(s: Session): Promise<StrataGate> }
      const memories = [await access.space(session), await access.space(other)]
      const namespaces = [runtime.namespaceFor(session), runtime.namespaceFor(other)]
      for (const [index, memory] of memories.entries()) {
        const block = (await memory.appendTurn({ user: 'shared sqlite marker', assistant: 'saved', threadId: index ? String(other.id) : String(session.id) })).sealedBlock!
        const event = await memory.addEvent({ id: 'shared-event', title: 'sqlite marker', summary: `workspace ${index} sqlite marker`,
          sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
        const job = await memory.claimNextGraphProjection()
        await memory.completeGraphProjection(job!.jobId, { reason: 'test', nodes: [{
          ref: 'sqlite', name: 'sqlite marker', type: 'tool', metadataProvenance: { name: [event.id] }, sourceEventIds: [event.id],
        }], edges: [] })
        const topicJob = await memory.claimNextTopicProjection()
        if (topicJob) await memory.completeTopicProjection(topicJob.jobId, { topics: [{
          title: 'sqlite topic', description: 'sqlite marker', sourceEventIds: [event.id], sections: [{ title: 'sqlite', sourceEventIds: [event.id] }], overview: [],
        }] })
        let run = (await memory.startMemoryDreaming(`cross-owner-${index}`, 'manual', {}))!
        const claim = { id: run.id, owner: run.owner, epoch: run.epoch }
        const action = { tool: 'dreaming_read', args: { kind: 'event', id: event.id } }
        const read = await dreamingTool(memory, run, action)
        run = await memory.dreaming({ ...claim, kind: 'checkpoint', trace: { ...action, result: read.result }, evidenceIds: read.evidenceIds, estimatedTokens: 0 })
        await memory.dreaming({ ...claim, kind: 'checkpoint', estimatedTokens: 0,
          trace: { tool: 'dreaming_search', args: { kind: 'experiences', query: 'sqlite' }, result: { items: [] } } })
        await memory.editDreamingExperience(claim, { kind: 'create', title: 'sqlite marker method',
          content: 'sqlite marker recovery method', scope: 'project', sourceEventIds: [event.id] })
        await memory.dreaming({ ...claim, kind: 'finish-unit' })
      }
      type Grouped = { batchId: string; evidenceRefs: string[]; groups: Array<{ namespace: string; isCurrentWorkspace: boolean; items: Array<Record<string, unknown>> }> }
      for (const result of [
        await runtime.searchEvents(session, 'sqlite marker', { limit: 20 }),
        await runtime.searchGraph(session, 'sqlite marker', 20),
        await runtime.searchRaw(session, 'sqlite marker', 20),
        await runtime.searchExperiences(session, 'sqlite marker', 20),
      ] as Grouped[]) {
        expect(result.groups.map((g) => g.namespace)).toEqual(namespaces)
        expect(result.groups.map((g) => g.isCurrentWorkspace)).toEqual([true, false])
        for (const group of result.groups) for (const item of group.items) {
          expect(item).not.toHaveProperty('namespace')
          expect(item).not.toHaveProperty('workspace')
        }
      }
      const selected = await runtime.searchEvents(session, 'sqlite marker', { workspace: 'Beta' }) as Grouped
      expect(selected.groups.map((g) => g.namespace)).toEqual([namespaces[1]])
      for (const result of [
        await runtime.searchGraph(session, 'sqlite marker', 20, { workspace: 'Beta' }),
        await runtime.searchRaw(session, 'sqlite marker', 20, 'all', 'Beta'),
        await runtime.searchExperiences(session, 'sqlite marker', 20, 0, { workspace: 'Beta' }),
      ] as Grouped[]) expect(result.groups.map(g => g.namespace)).toEqual([namespaces[1]])
      const graph = await runtime.searchGraph(session, 'sqlite marker', 20, { workspace: 'Beta' }) as Grouped
      const graphId = String(graph.groups[0]!.items[0]!.id)
      expect((await runtime.expandGraphNode(session, graphId, 'Beta') as any).results.namespace).toBe(namespaces[1])
      const betaBlock = memories[1]!.listBlocks()[0]!
      expect((await runtime.expandBlock(session, betaBlock.id, 'L4', 'Beta') as any).results.namespace).toBe(namespaces[1])
      const betaBlocks = await runtime.blocks(session, 'namespace', { workspace: 'Beta' }) as Grouped
      expect(betaBlocks.groups.map(g => g.namespace)).toEqual([namespaces[1]])
      const current = await runtime.searchEvents(session, 'sqlite marker', { scope: 'current' }) as Grouped
      expect(current.groups.map((g) => g.namespace)).toEqual([namespaces[0]])
      const all = await runtime.searchEvents(session, 'sqlite marker') as Grouped
      expect(new Set(all.evidenceRefs).size).toBe(2)
      const ref = String(all.groups[1]!.items[0]!.evidenceRef)
      const before = memories.map((m) => m.listAllEvents()[0]!.weight.mentionCount)
      await runtime.assess(session, { verdict: 'sufficient', evidence_refs: [ref], fit: 'source', missing: '', next_strategy: 'answer' }, all.batchId)
      await runtime.recordUse(session, 'cross-real-search', [ref], all.batchId)
      expect(memories.map((m) => m.listAllEvents()[0]!.weight.mentionCount)).toEqual([before[0], before[1]! + 1])
      const blocks = await runtime.blocks(session, 'all') as Grouped
      expect(blocks.groups.map((g) => g.namespace)).toEqual(namespaces)
      const topics = await runtime.listTopics(session) as { otherWorkspaces: Array<{ namespace: string }> }
      expect(topics.otherWorkspaces.map((w) => w.namespace)).toContain(namespaces[1])
      const topicGroups = await runtime.listTopics(session, { scope: 'all' }) as Grouped
      expect(topicGroups.groups.map((g) => g.namespace)).toEqual(namespaces)
      const betaTopics = await runtime.listTopics(session, { workspace: 'Beta' }) as Grouped
      expect(betaTopics.groups.map(g => g.namespace)).toEqual([namespaces[1]])
      const topicId = String(betaTopics.groups[0]!.items[0]!.id)
      expect(await runtime.expandTopic(session, topicId)).toMatchObject({ namespace: namespaces[1] })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps parallel retrieval batches independently assessable and recordable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-dsh-parallel-batches-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime({
      database,
      namespaceMode: 'project',
      namespacePrefix: 'dsh',
      globalNamespace: 'global',
      blockTurnSize: 1,
      blockDecayLambda: 0.3,
      ingestSubagents: false,
      maxOutputTokens: 2048,
    }, fakeModels)
    const citationEvents: Array<{ type: string; data: Record<string, unknown> }> = []
    const activeSession = {
      ...session,
      snapshotEvents: () => [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 10 } }],
      append: vi.fn((type: string, data: Record<string, unknown>) => {
        citationEvents.push({ type, data })
        return { type, data, seq: citationEvents.length, time: citationEvents.length + 1 }
      }),
    } as unknown as Session
    const namespace = runtime.namespaceFor(activeSession)

    try {
        await enableGraph(runtime)
      const memory = await (runtime as unknown as { space: (active: Session) => Promise<StrataGate> })
        .space(activeSession)
      await memory.appendTurn({
        user: 'Use pnpm for this project.',
        assistant: 'Recorded.',
        threadId: String(activeSession.id),
      })
      const sourceBlock = memory.listBlocks()[0]!
      const event = await memory.addEvent({
        title: 'Use pnpm',
        summary: 'The project package manager is pnpm.',
        sourceMessageIds: [sourceBlock.l5Raw[0]!.id],
        sourceBlockId: sourceBlock.id,
      })
      const projection = await memory.claimNextGraphProjection()
      expect(projection).not.toBeNull()
      await memory.completeGraphProjection(projection!.jobId, {
        reason: 'package manager state',
        nodes: [{
          ref: 'pnpm',
          name: 'pnpm',
          type: 'tool',
          metadataProvenance: { name: [event.id] },
          state: 'selected package manager',
          facts: [{ key: 'role', value: 'project package manager', sourceEventIds: [event.id] }],
          sourceEventIds: [event.id],
        }],
        edges: [],
      })
      await memory.addEvent({
        title: 'pnpm compatibility note',
        summary: 'A second pnpm Event should remain unreinforced unless its ref is assessed and used.',
        sourceMessageIds: [sourceBlock.l5Raw[0]!.id],
        sourceBlockId: sourceBlock.id,
      })

      type Batch = { batchId: string; evidenceRefs: string[] }
      const [eventBatch, graphBatch, rawBatch, blockBatch] = await Promise.all([
        runtime.searchEvents(activeSession, 'pnpm') as Promise<Batch>,
        runtime.searchGraph(activeSession, 'pnpm') as Promise<Batch>,
        runtime.searchRaw(activeSession, 'pnpm') as Promise<Batch>,
        runtime.blocks(activeSession) as Promise<Batch>,
      ])
      expect(new Set([eventBatch.batchId, graphBatch.batchId, rawBatch.batchId, blockBatch.batchId]).size).toBe(4)
      expect(eventBatch.evidenceRefs).not.toHaveLength(0)
      expect(graphBatch.evidenceRefs).not.toHaveLength(0)
      expect(rawBatch.evidenceRefs).not.toHaveLength(0)
      expect(blockBatch.evidenceRefs).not.toHaveLength(0)
      const pendingBatchIds = runtime.pendingBatchIds(activeSession)
      expect(new Set(pendingBatchIds)).toEqual(new Set([
        eventBatch.batchId,
        graphBatch.batchId,
        rawBatch.batchId,
        blockBatch.batchId,
      ]))
      const latestBatchId = pendingBatchIds.at(-1)!

      const eventRef = eventBatch.evidenceRefs[0]!
      const graphRef = graphBatch.evidenceRefs[0]!
      const assessment = await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: [eventRef, graphRef, graphRef, 'event:not-real'],
        fit: 'The Event directly records the decision.',
        missing: '',
        next_strategy: 'answer',
      }, eventBatch.batchId) as {
        batchId: string
        evidenceRefs: string[]
        rejectedEvidenceRefs: Array<{ ref: string; reason: string }>
      }
      expect(assessment).toMatchObject({
        batchId: eventBatch.batchId,
        evidenceRefs: [eventRef],
        rejectedEvidenceRefs: [
          { ref: graphRef, reason: 'not_in_batch' },
          { ref: graphRef, reason: 'duplicate' },
          { ref: 'event:not-real', reason: 'not_in_batch' },
        ],
      })

      const invalidRefs = [
        eventRef,
        ...eventBatch.evidenceRefs.slice(1),
        graphRef,
        'event:not-real',
        ' ',
      ]
      await expect(runtime.recordUse(
        activeSession,
        'parallel-invalid',
        invalidRefs,
        eventBatch.batchId,
      )).rejects.toSatisfy((error: Error) => {
        expect(error.message).toContain('memory_evidence rejected invalid evidence refs')
        expect(error.message).toContain(eventBatch.batchId)
        expect(error.message).toContain(graphRef)
        expect(error.message).toContain('event:not-real')
        expect(error.message).toContain('not_adopted')
        expect(error.message).toContain('not_in_batch')
        expect(error.message).toContain('invalid_ref')
        expect(error.message).toContain(`Available refs for ${eventBatch.batchId}`)
        expect(error.message).toContain(`Latest batch: ${latestBatchId}`)
        for (const ref of eventBatch.evidenceRefs.slice(1)) expect(error.message).toContain(ref)
        return true
      })
      expect(runtime.pendingBatchIds(activeSession)).toContain(eventBatch.batchId)

      const recordedEvent = await runtime.recordUse(
        activeSession,
        'parallel-event',
        [eventRef, eventRef],
        eventBatch.batchId,
      ) as { batchId: string; evidenceRefs: string[]; duplicateEvidenceRefs: string[]; citations: Array<Record<string, unknown>> }
      expect(recordedEvent).toMatchObject({
        batchId: eventBatch.batchId,
        evidenceRefs: [eventRef],
        duplicateEvidenceRefs: [eventRef],
        citations: [expect.objectContaining({ kind: 'event', evidenceRef: eventRef, detailKind: 'eventId' })],
      })

      await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: graphBatch.evidenceRefs,
        fit: 'The graph node reflects Event-backed current state.',
        missing: '',
        next_strategy: 'answer',
      }, graphBatch.batchId)
      const recordedGraph = await runtime.recordUse(activeSession, 'parallel-graph', graphBatch.evidenceRefs, graphBatch.batchId) as { citations: Array<Record<string, unknown>> }
      expect(recordedGraph.citations).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'graph', evidenceRef: graphBatch.evidenceRefs[0], detailKind: 'nodeId' }),
      ]))

      // rawBatch is older than blockBatch but remains addressable after newer batches are created.
      await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: rawBatch.evidenceRefs,
        fit: 'The archived source message directly states the choice.',
        missing: '',
        next_strategy: 'answer',
      }, rawBatch.batchId)
      const recordedRaw = await runtime.recordUse(activeSession, 'parallel-raw', rawBatch.evidenceRefs, rawBatch.batchId) as { citations: Array<Record<string, unknown>> }
      expect(recordedRaw.citations).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'block', evidenceRef: rawBatch.evidenceRefs[0], detailKind: 'blockId' }),
      ]))

      const expandedBatch = await runtime.expandBlock(activeSession, sourceBlock.id, 'L5') as Batch
      await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: expandedBatch.evidenceRefs,
        fit: 'The expanded Block contains the exact source wording.',
        missing: '',
        next_strategy: 'answer',
      }, expandedBatch.batchId)
      const recordedExpanded = await runtime.recordUse(activeSession, 'parallel-expanded-block', expandedBatch.evidenceRefs, expandedBatch.batchId) as { citations: Array<Record<string, unknown>> }
      expect(recordedExpanded.citations).toEqual([
        expect.objectContaining({ kind: 'block', id: sourceBlock.id, level: 5, expanded: true, detailKind: 'blockId' }),
      ])
      await runtime.recordUse(activeSession, 'parallel-block-empty', [], blockBatch.batchId)
      expect(runtime.needsRecordUse(activeSession)).toBe(false)
      expect(recordedEvent).toMatchObject({ namespace })
      expect(citationEvents).not.toContainEqual(expect.objectContaining({
        type: 'stratagate/memory-citations',
      }))

      const receipts = (await runtime.adminSnapshot(namespace))?.usageReceipts ?? []
      expect(receipts).toContainEqual(expect.objectContaining({
        id: 'dsh:session-runtime:tool:parallel-event',
        audit: expect.objectContaining({ batchId: eventBatch.batchId, evidenceRefs: [eventRef] }),
      }))
      expect(receipts).toContainEqual(expect.objectContaining({
        id: 'dsh:session-runtime:tool:parallel-graph',
        audit: expect.objectContaining({ batchId: graphBatch.batchId, evidenceRefs: graphBatch.evidenceRefs }),
      }))
      expect(receipts).toContainEqual(expect.objectContaining({
        id: 'dsh:session-runtime:tool:parallel-block-empty',
        audit: expect.objectContaining({ batchId: blockBatch.batchId, evidenceRefs: [] }),
      }))

      // Existing sequential calls remain valid when batch_id is omitted.
      const sequential = await runtime.searchEvents(activeSession, 'pnpm') as Batch
      await runtime.assess(activeSession, {
        verdict: 'sufficient',
        evidence_refs: sequential.evidenceRefs,
        fit: 'Direct Event evidence.',
        missing: '',
        next_strategy: 'answer',
      })
      await runtime.recordUse(activeSession, 'sequential-compatible', sequential.evidenceRefs)
      expect(runtime.needsRecordUse(activeSession)).toBe(false)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

function agentRuntimeConfig(database: string, extra: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    database,
    namespaceMode: 'project',
    namespacePrefix: 'dsh',
    globalNamespace: 'global',
    blockTurnSize: 1,
    blockDecayLambda: 0.3,
    ingestSubagents: false,
    maxOutputTokens: 2048,
    ...extra,
  }
}

function sessionWithId(id: string): Session {
  return {
    id,
    header: { id, version: 0, createdAt: 0, cwd: 'C:\\work\\project' },
    snapshotEvents: () => [],
    eventAt: () => undefined,
  } as unknown as Session
}

describe('DSH runtime agent memory', () => {
  it('binds memory_event to the current user message before the turn is ingested', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-current-source-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), fakeModels)
    const activeSession = {
      ...session,
      snapshotEvents: () => turnEvents(2).slice(0, 2),
    } as unknown as Session
    try {
      const memory = await (runtime as unknown as { space(s: Session): Promise<StrataGate> }).space(activeSession)
      await memory.appendTurn({ user: 'Hello.', assistant: 'How can I help?', threadId: String(activeSession.id) }, { deferProcessing: true })
      const recorded = await runtime.recordAgentMemory(activeSession, 'Atlas 部署到 eu-west-1。', 'decision') as Record<string, unknown>
      const event = memory.listAgentEvents().find(({ id }) => id === recorded.eventId)!
      expect(event.sourceMessageIds).toEqual(['dsh:session-runtime:turn:2:user'])
      expect(memory.listOpenTail(String(activeSession.id)).map(({ id }) => id)).toContain('dsh:session-runtime:turn:2:user')

      const threadId = String(activeSession.id)
      await memory.appendTurn({
        user: 'remember pnpm 2', assistant: '已记录。', threadId,
        userMessageId: 'dsh:session-runtime:turn:2:user',
      }, { deferDerivation: true })
      // blockTurnSize is 1 and the earlier deferred turn occupies that slot, so
      // this completed reservation stays open until the next seal. It must
      // still exist exactly once, with the original text.
      const stored = () => [
        ...memory.listOpenTail(threadId),
        ...memory.listBlocks().flatMap(({ l5Raw }) => l5Raw),
      ].filter(({ id }) => id === 'dsh:session-runtime:turn:2:user')
      expect(stored()).toHaveLength(1)
      expect(stored()[0]?.content).toBe('remember pnpm 2')
      await memory.resumePendingWork({ deferDerivation: true })
      expect(memory.listOpenTail(threadId).some(({ id }) => id === 'dsh:session-runtime:turn:2:user')).toBe(false)
      expect(memory.listBlocks().flatMap(({ l5Raw }) => l5Raw).filter(({ id }) => id === 'dsh:session-runtime:turn:2:user')).toHaveLength(1)
      expect(memory.listAgentEvents().find(({ id }) => id === recorded.eventId)!.sourceMessageIds)
        .toEqual(['dsh:session-runtime:turn:2:user'])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not seal the reserved current user message when that message fills the block', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-reserve-seal-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db'), { blockTurnSize: 2 }), fakeModels)
    const activeSession = {
      ...session,
      snapshotEvents: () => turnEvents(2).slice(0, 2),
    } as unknown as Session
    try {
      const memory = await (runtime as unknown as { space(s: Session): Promise<StrataGate> }).space(activeSession)
      await memory.appendTurn({
        user: 'Hello.', assistant: 'How can I help?', threadId: String(activeSession.id),
      })
      expect(memory.listBlocks()).toHaveLength(0)
      const recorded = await runtime.recordAgentMemory(activeSession, 'Atlas 部署到 eu-west-1。', 'decision') as { eventId: string }
      await memory.resumePendingWork({ deferDerivation: true })
      expect(memory.hasSealableTail()).toBe(false)
      expect(memory.listBlocks()).toHaveLength(0)
      expect(memory.listOpenTail(String(activeSession.id)).map(({ id }) => id))
        .toContain('dsh:session-runtime:turn:2:user')

      await memory.appendTurn({
        user: 'remember pnpm 2', assistant: '已记录。', threadId: String(activeSession.id),
        userMessageId: 'dsh:session-runtime:turn:2:user',
      }, { deferDerivation: true })
      const copies = memory.listBlocks().flatMap(({ l5Raw }) => l5Raw).filter(({ id }) => id === 'dsh:session-runtime:turn:2:user')
      expect(copies).toHaveLength(1)
      expect(copies[0]?.content).toBe('remember pnpm 2')
      expect(memory.listAgentEvents().find(({ id }) => id === recorded.eventId)!.sourceMessageIds)
        .toEqual(['dsh:session-runtime:turn:2:user'])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('records a long-term agent event, merges it into searchEvents, and reinforces it on use', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-runtime-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), fakeModels)
    try {
      const recorded = await runtime.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
      expect(recorded).toMatchObject({
        recorded: true,
        action: 'ADDED',
        gate: 'clear-new',
        namespace: expect.stringContaining('dsh:project:'),
      })
      expect(recorded.eventId).toBeDefined()

      const batch = await runtime.searchEvents(session, 'pnpm 包管理器') as {
        batchId: string
        evidenceRefs: string[]
        results: Array<Record<string, unknown>>
      }
      const eventRef = `event:${String(recorded.eventId)}`
      expect(batch.evidenceRefs).toContain(eventRef)
      expect(groupedItems<any>(batch)).toContainEqual(expect.objectContaining({
        id: recorded.eventId,
        source: 'agent-recorded',
        criticality: 'preference',
      }))

      await runtime.assess(session, {
        verdict: 'sufficient',
        evidence_refs: batch.evidenceRefs,
        fit: 'The event records the package-manager preference.',
        missing: '',
        next_strategy: 'answer',
      })
      const recordedUse = await runtime.recordUse(session, 'agent-use-1', [eventRef]) as Record<string, unknown>
      expect(recordedUse).toMatchObject({ incremented: 1 })

      const dashboard = await runtime.adminAgentMemories({ sessionId: 'session-runtime' }) as {
        items: Array<Record<string, unknown>>
      }
      expect(dashboard.items).toHaveLength(1)
      expect(dashboard.items[0]).toMatchObject({
        id: recorded.eventId,
        status: 'active',
        category: 'preference',
        content: '用户偏好 pnpm 作为包管理器。',
        sessionId: 'session-runtime',
      })
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reinforces the existing memory instead of writing an exact duplicate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-duplicate-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), fakeModels)
    try {
      const first = await runtime.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
      expect(first.action).toBe('ADDED')
      const second = await runtime.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
      expect(second).toMatchObject({
        recorded: false,
        action: 'REINFORCED',
        gate: 'exact-duplicate',
        reinforcedEventId: first.eventId,
      })
      const dashboard = await runtime.adminAgentMemories({}) as { items: unknown[] }
      expect(dashboard.items).toHaveLength(1)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('conflict-marks ambiguous recordings when no decider is available', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-heuristic-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), fakeModels)
    try {
      const memory = await (runtime as unknown as { space(s: Session): Promise<StrataGate> }).space(session)
      await memory.appendTurn(
        { user: 'The deployment pipeline uses GitHub Actions.', assistant: 'Noted.' },
        { deferDerivation: true },
      )
      const block = memory.listBlocks().at(-1)!
      const passive = await memory.addEvent({
        title: 'Deployment pipeline uses GitHub Actions',
        summary: 'The deployment pipeline uses GitHub Actions for every release.',
        sourceBlockId: block.id,
        sourceMessageIds: [block.l5Raw[0]!.id],
      })

      const result = await runtime.recordAgentMemory(session, 'The deployment pipeline switched to GitLab.') as Record<string, unknown>
      expect(result).toMatchObject({
        recorded: true,
        action: 'CONFLICT_MARKED',
        gate: 'heuristic-conflict',
        existingEventIds: [passive.id],
      })
      const agentEvent = memory.listAgentEvents()[0]!
      expect(agentEvent.temporal.conflictsWithEventIds).toEqual([passive.id])
      const passiveAfter = memory.listEvents().find(({ id }) => id === passive.id)!
      expect(passiveAfter.temporal.conflictsWithEventIds).toEqual([agentEvent.id])
      expect(passiveAfter.status).toBe('active')
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('runs the external-memory decider once for ambiguous facts and supersedes across pools', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-decider-'))
    const decider = vi.fn(async ({ matches }: { matches: Array<{ event: { id: string } }> }) => ({
      action: 'SUPERSEDE',
      existingEventIds: [matches[0]!.event.id],
      confidence: 0.92,
      reason: '明确的新状态',
    }))
    const models = { ...fakeModels, externalMemoryDecider: decider } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db')), models)
    try {
      const memory = await (runtime as unknown as { space(s: Session): Promise<StrataGate> }).space(session)
      await memory.appendTurn(
        { user: 'The deployment pipeline uses GitHub Actions.', assistant: 'Noted.' },
        { deferDerivation: true },
      )
      const block = memory.listBlocks().at(-1)!
      const passive = await memory.addEvent({
        title: 'Deployment pipeline uses GitHub Actions',
        summary: 'The deployment pipeline uses GitHub Actions for every release.',
        sourceBlockId: block.id,
        sourceMessageIds: [block.l5Raw[0]!.id],
      })

      const result = await runtime.recordAgentMemory(session, 'The deployment pipeline switched to GitLab.') as Record<string, unknown>
      expect(decider).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({
        action: 'SUPERSEDED',
        gate: 'decider',
        confidence: 0.92,
        reason: '明确的新状态',
        existingEventIds: [passive.id],
      })
      const passiveAfter = memory.listEvents().find(({ id }) => id === passive.id)!
      expect(passiveAfter.status).toBe('superseded')
      expect(passiveAfter.supersededBy).toBe(result.eventId)
      expect(passiveAfter.weight.forcedCap).toBe(0.1)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps recorded memories across restarts and available to later sessions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-persist-'))
    const database = join(directory, 'memory.db')
    const first = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
    const recorded = await first.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
    await first.close()

    const second = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
    try {
      // Long-term memory: another session finds the recorded event.
      const otherBatch = await second.searchEvents(sessionWithId('session-other'), 'pnpm') as {
        evidenceRefs: string[]
      }
      expect(otherBatch.evidenceRefs).toContain(`event:${String(recorded.eventId)}`)
      const dashboard = await second.adminAgentMemories({}) as {
        items: Array<Record<string, unknown>>
      }
      expect(dashboard.items).toHaveLength(1)
      expect(dashboard.items[0]).toMatchObject({ sessionId: 'session-runtime' })
    } finally {
      await second.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects recording and surfacing when the feature is disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-disabled-'))
    const runtime = new StrataGateRuntime(agentRuntimeConfig(join(directory, 'memory.db'), { agentMemoryEnabled: false }), fakeModels)
    try {
      expect(runtime.agentMemoryEnabled).toBe(false)
      await expect(runtime.recordAgentMemory(session, '用户偏好 pnpm。')).rejects.toThrow('agentMemoryEnabled=false')
      const dashboard = await runtime.adminAgentMemories({ includeArchived: true }) as { items: unknown[] }
      expect(dashboard.items).toEqual([])
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('applies the configured agent memory retrieval weight to merged search', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-weight-'))
    const runtime = new StrataGateRuntime(
      agentRuntimeConfig(join(directory, 'memory.db'), { agentMemoryRetrievalWeight: 0 }),
      fakeModels,
    )
    try {
      const recorded = await runtime.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
      expect(recorded.action).toBe('ADDED')
      // Weight 0 keeps the recording stored but never surfaced through search.
      const batch = await runtime.searchEvents(session, 'pnpm 包管理器') as { evidenceRefs: string[] }
      expect(batch.evidenceRefs).not.toContain(`event:${String(recorded.eventId)}`)
      const dashboard = await runtime.adminAgentMemories({}) as { items: unknown[] }
      expect(dashboard.items).toHaveLength(1)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('tunes the agent retrieval weight at runtime and restores it after a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-weight-knob-'))
    const database = join(directory, 'memory.db')
    const first = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
    try {
      const recorded = await first.recordAgentMemory(session, '用户偏好 pnpm 作为包管理器。', 'preference') as Record<string, unknown>
      const eventRef = `event:${String(recorded.eventId)}`
      expect((await first.searchEvents(session, 'pnpm 包管理器') as { evidenceRefs: string[] }).evidenceRefs).toContain(eventRef)
      expect(await first.adminSetAgentMemoryRetrievalWeight(0)).toBe(0)
      expect((await first.searchEvents(session, 'pnpm 包管理器') as { evidenceRefs: string[] }).evidenceRefs).not.toContain(eventRef)
      expect(() => first.adminSetAgentMemoryRetrievalWeight(9)).toThrow('between 0 and 5')
      await first.close()

      // The knob is persisted next to the Block settings and restored on startup.
      const second = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
      try {
        await second.syncConfiguredSettings()
        expect(second.adminAgentMemoryRetrievalWeight()).toBe(0)
        expect((await second.searchEvents(session, 'pnpm 包管理器') as { evidenceRefs: string[] }).evidenceRefs).not.toContain(eventRef)
      } finally {
        await second.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('enforces authorization for explicit supersede, update, and forget across both Event pools and persists across reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-edit-auth-'))
    const database = join(directory, 'memory.db')
    const first = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
    try {
      let derivedPinnedId = ''
      let correctionId = ''
      let extraId = ''
      try {
        const memory = await (first as unknown as { space(s: Session): Promise<StrataGate> }).space(session)
        const block = (await memory.appendTurn({
          user: '0.3.0 引入了主动记忆。', assistant: '已记录。', threadId: 'history-thread',
        })).sealedBlock!
        const derivedPinned = await memory.addEvent({
          title: '0.3.0 主动记忆',
          summary: '0.3.0 引入了主动记忆。',
          criticality: 'safety',
          sourceBlockId: block.id,
          sourceMessageIds: [block.l5Raw[0]!.id],
        })
        await memory.pinEvent(derivedPinned.id, true)
        derivedPinnedId = derivedPinned.id
        const correction = await first.recordAgentMemory(session, '主动记忆在 0.3.39 才引入，不是 0.3.0。', 'correction') as { eventId: string }
        correctionId = correction.eventId

        await expect(first.recordAgentMemory(session, '更正版本记录', 'correction', {
          supersedesEventIds: [derivedPinned.id],
        })).rejects.toThrow(/user_authorized/)
        await expect(first.updateAgentMemoryEvent(session, {
          id: correction.eventId,
          supersedesEventIds: [derivedPinned.id],
          userAuthorized: false,
        })).rejects.toThrow(/user_authorized/)
        await expect(first.forgetAgentMemory(session, derivedPinned.id, false)).rejects.toThrow(/user_authorized/)

        const updated = await first.updateAgentMemoryEvent(session, {
          id: correction.eventId,
          title: '主动记忆引入版本更正',
          summary: '主动记忆在 0.3.39 引入，不是 0.3.0。',
          supersedesEventIds: [derivedPinned.id],
          userAuthorized: true,
        })
        expect(updated).toMatchObject({
          updated: true,
          eventId: correction.eventId,
          supersedesEventIds: [derivedPinned.id],
        })

        const activeSession = {
          ...session,
          deriveMessages: () => [{ id: 'q1', role: 'user', content: [{ type: 'text', text: '主动记忆是什么版本引入的？' }], source: { kind: 'user' } }],
        } as unknown as Session
        const context = await first.buildAutoContext(activeSession)
        const injected = context.split('\n').flatMap((line) => {
          if (!line.startsWith('- {')) return []
          const value = JSON.parse(line.slice(2)) as { id?: string }
          return value.id ? [value] : []
        })
        expect(injected.some((item) => item.id === derivedPinned.id)).toBe(false)
        expect(injected).toContainEqual(expect.objectContaining({
          id: correction.eventId,
          status: 'active',
          temporal: expect.objectContaining({ supersedesEventIds: [derivedPinned.id] }),
        }))

        const extra = await first.recordAgentMemory(session, '临时记住端口 9999。', 'fact') as { eventId: string }
        extraId = extra.eventId
        await first.forgetAgentMemory(session, extra.eventId, true, '用户不再需要')
      } finally {
        await first.close()
      }

      const second = new StrataGateRuntime(agentRuntimeConfig(database), fakeModels)
      try {
        const reopened = await (second as unknown as { space(s: Session): Promise<StrataGate> }).space(session)
        expect(reopened.listEvents().find((e) => e.id === derivedPinnedId)).toMatchObject({
          status: 'superseded',
          supersededBy: correctionId,
        })
        expect(reopened.listAgentEvents().find((e) => e.id === correctionId)).toMatchObject({
          title: '主动记忆引入版本更正',
          summary: '主动记忆在 0.3.39 引入，不是 0.3.0。',
          temporal: expect.objectContaining({ supersedesEventIds: [derivedPinnedId] }),
        })
        expect(reopened.listAgentEvents().find((e) => e.id === extraId)?.status).toBe('forgotten')
      } finally {
        await second.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
