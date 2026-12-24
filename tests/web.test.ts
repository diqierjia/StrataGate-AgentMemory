import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { selectDailyInjectionDates } from '../src/daily-notes.js'
import type { DshModelBridge } from '../src/llm.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { StrataGateSnapshot } from '@diqier/stratagate'
import { StrataGate } from '@diqier/stratagate'
import { StrataGateRuntime } from '../src/runtime.js'
import { handleAdminRequest, type WebResponse } from '../src/web.js'

const fullFailure = 'StrataGate model response was not valid JSON\nRaw response (full):\n' + 'x'.repeat(600)

const snapshot: StrataGateSnapshot = {
  schemaVersion: 14,
  currentTurn: 8,
  blockTurnSize: 4,
  blockDecayLambda: 0.3,
  openTail: [],
  blocks: [{
    id: 'blk_1',
    sequence: 1,
    startTurn: 1,
    endTurn: 4,
    createdAt: '2026-08-18T00:00:00.000Z',
    shouldExtract: true,
    l0Title: 'Package manager',
    l0Tags: ['pnpm'],
    l1Summary: 'Use pnpm for this project.',
    l2Keypoints: ['pnpm'],
    l3Condensed: 'Use pnpm.',
    l4Readable: 'Use pnpm.',
    l5Raw: [{
      id: 'msg_1',
      role: 'user',
      content: 'Use pnpm. api_key=super-secret-value',
      createdAt: '2026-08-18T00:00:00.000Z',
      toolCalls: [{ name: 'fetch', arguments: { authorization: 'Bearer abcdefghijklmnop' } }],
    }],
    pointerCurrentLevel: 5,
    pointerAnchorLevel: 5,
    pointerAnchorBlockPosition: 1,
    lastLiftedAt: null,
    lastLiftedBy: null,
    processingStatus: 'ready',
  }],
  summaryJobs: [],
  events: [{
    id: 'evt_1',
    formedTurn: 4,
    title: 'Use pnpm',
    summary: 'The project uses pnpm.',
    tags: ['pnpm'],
    quotes: ['Use pnpm.'],
    sourceMessageIds: ['msg_1'],
    sourceBlockId: 'blk_1',
    temporal: {},
    scope: 'project',
    criticality: 'routine',
    status: 'active',
    supersededBy: null,
    weight: { mentionCount: 2, lastAdoptedTurn: 8, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
    createdAt: '2026-08-18T00:00:00.000Z',
    updatedAt: '2026-08-18T00:00:00.000Z',
  }],
  agentEvents: [],
  graphNodes: [{
    id: 'node_1', name: 'pnpm', type: 'tool', aliases: [], currentState: '项目包管理器', facts: [],
    status: 'active', confidence: 0.95, sourceEventIds: ['evt_1'],
    createdAt: '2026-08-18T00:00:00.000Z', updatedAt: '2026-08-18T00:00:00.000Z',
  }],
  graphEdges: [],
  graphProjectionJobs: [{
    id: 'gproj_1', sourceEventIds: ['evt_1'], projectorVersion: 1, status: 'completed', attempts: 1,
    priority: 1, nodeIds: ['node_1'], edgeIds: [], reason: 'projected', lastError: null, nextRetryAt: null,
    createdAt: '2026-08-18T00:00:00.000Z', updatedAt: '2026-08-18T00:00:00.000Z',
  }],
  elements: [{
    id: 'el_1',
    name: 'pnpm',
    type: 'tool',
    aliases: [],
    currentState: 'The project package manager.',
    facts: [],
    sourceEventIds: ['evt_1'],
    sourceMessageIds: ['msg_1'],
    weight: { mentionCount: 1, lastAdoptedTurn: 8, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
    createdAt: '2026-08-18T00:00:00.000Z',
    updatedAt: '2026-08-18T00:00:00.000Z',
  }],
  extractionJobs: [{
    blockId: 'blk_1',
    status: 'succeeded',
    attempts: 1,
    lastError: null,
    nextRetryAt: null,
    updatedAt: '2026-08-18T00:01:00.000Z',
  }, {
    blockId: 'blk_failed', status: 'failed', attempts: 2, lastError: fullFailure, nextRetryAt: null, updatedAt: '2026-08-18T00:02:00.000Z',
  }],
  elementProjectionJobs: [],
  usageReceipts: [{
    id: 'dsh:s1:tool:c1',
    eventIds: ['evt_1'],
    elementIds: [],
    audit: {
      sessionId: 's1',
      turn: 8,
      batchId: 'batch_4',
      evidenceRefs: ['event:evt_1'],
      verdict: 'sufficient',
      fit: 'Direct project decision.',
      missing: '',
      nextStrategy: 'answer',
    },
    createdAt: '2026-08-18T00:01:00.000Z',
  }],
  ingestionReceipts: [],
  externalMemoryImportJobs: [],
}

let updatedLambda: number | null = null
let updatedEventLambda: number | null = null
let updatedTurnSize: number | null = null
let updatedAgentWeight: number | null = null
let expandedBlock: { namespace: string; id: string; target: string | number } | null = null
const runtime = {
  adminNamespaces: async () => ['dsh:project:test'],
  adminSnapshot: async (namespace: string) => namespace === 'dsh:project:test' ? snapshot : null,
  adminSnapshotEntries: async () => [{ namespace: 'dsh:project:test', revision: 7, snapshot }],
  adminDataDirectory: () => 'C:\\Users\\tester\\.dsh\\stratagate',
  adminWorkspaceName: () => 'StrataGate',
  adminAgentMemoryRetrievalWeight: () => 1,
  adminSetBlockTurnSize: async (value: number) => {
    updatedTurnSize = value
    return value
  },
  adminSetBlockDecayLambda: async (value: number) => {
    updatedLambda = value
    return value
  },
  adminSetEventDecayLambda: async (value: number) => {
    updatedEventLambda = value
    return value
  },
  adminSetAgentMemoryRetrievalWeight: (value: number) => {
    updatedAgentWeight = value
    return value
  },
  adminExpandBlock: async (namespace: string, id: string, target: string | number) => {
    expandedBlock = { namespace, id, target }
    return { id, level: Number(String(target).replace(/^L/i, '')) }
  },
} as unknown as StrataGateRuntime

const waitingRuntime = {
  adminNamespaces: async () => ['dsh:project:waiting'],
  adminSnapshot: async (namespace: string) => namespace === 'dsh:project:waiting'
    ? { ...snapshot, blocks: snapshot.blocks.map((block) => ({ ...block, shouldExtract: true })), extractionJobs: [] }
    : null,
} as unknown as StrataGateRuntime

const skippedRuntime = {
  adminNamespaces: async () => ['dsh:project:skipped'],
  adminSnapshot: async (namespace: string) => namespace === 'dsh:project:skipped'
    ? { ...snapshot, blocks: snapshot.blocks.map((block) => ({ ...block, shouldExtract: false })), extractionJobs: [] }
    : null,
} as unknown as StrataGateRuntime

async function request(url: string, method = 'GET', targetRuntime = runtime, body?: unknown, requestHeaders?: Record<string, string>): Promise<{ status: number; body: any; headers: Record<string, string> }> {
  const headers: Record<string, string> = {}
  let text = ''
  const response: WebResponse = {
    statusCode: 0,
    setHeader: (name, value) => { headers[name] = value },
    end: (body) => { text = body },
  }
  await handleAdminRequest(targetRuntime, { method, url, body, ...(requestHeaders ? { headers: requestHeaders } : {}) }, response)
  return { status: response.statusCode, body: text ? JSON.parse(text) : null, headers }
}

describe('StrataGate admin routes', () => {
  it('returns authoritative project mappings and resolves a session without guessing its directory', async () => {
    const ns = 'dsh:workspace:project-b'
    const projects = [{ projectId: 'project-b', title: 'B', primaryDirectory: 'C:/same', directories: ['C:/same', 'D:/extra'], sessionIds: ['s-b'], environmentId: 'env', namespace: ns }]
    const target = { ...runtime, hasWorkspaceProjectMapping: () => true, listWorkspaceProjectMetadata: () => projects,
      resolveKnownSessionNamespace: async (id: string) => id === 's-b' ? ns : undefined,
      adminNamespaces: async () => [ns], adminSnapshot: async (value: string) => value === ns ? snapshot : null } as unknown as StrataGateRuntime
    const overview = await request('/api/stratagate/overview', 'GET', target)
    expect(overview.body.workspaceNamespaces).toEqual({ 'project-b': ns })
    expect(overview.body.workspaceProjects[0]).toMatchObject({ directories: ['C:/same', 'D:/extra'], namespace: ns })
    const blocks = await request('/api/stratagate/memories?kind=blocks&threadId=s-b', 'GET', target)
    expect(blocks.status).toBe(200)
    expect(blocks.body.namespace).toBe(ns)
    expect((await request('/api/stratagate/memories?kind=blocks&threadId=unknown', 'GET', target)).status).toBe(404)
  })

  it('serves the configured memory model catalog through a read-only endpoint', async () => {
    const catalog = { selection: { mode: 'auto' }, providers: [{ id: 'cheap', name: 'Cheap' }], models: [{ id: 'fast', name: 'Fast' }] }
    const adminMemoryModelCatalog = vi.fn(async () => catalog)
    const target = { adminMemoryModelCatalog } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/models?provider=cheap', 'GET', target)
    expect(result.status).toBe(200)
    expect(result.body).toEqual(catalog)
    expect(adminMemoryModelCatalog).toHaveBeenCalledWith('cheap')
    expect((await request('/api/stratagate/models', 'GET', target)).body).toEqual(catalog)
    expect(adminMemoryModelCatalog).toHaveBeenLastCalledWith(undefined)
    expect((await request('/api/stratagate/models?key=secret', 'GET', target)).status).toBe(400)
    expect((await request('/api/stratagate/models', 'POST', target)).status).toBe(405)
    expect(adminMemoryModelCatalog).toHaveBeenCalledTimes(2)
  })
  it('uses sealed coordinates for 75 blocks with 10 pending and agrees with core through recovery and expansion', async () => {
    const failures = new Set([1, 6, 13, 22, 31, 40, 49, 58, 67, 75].map(String))
    const memory = StrataGate.inMemory({ blockTurnSize: 1, summarizer: async (messages) => {
      if (failures.has(messages[0]!.content)) throw new Error('synthetic pending')
      return { l0Title: messages[0]!.content, l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: false }
    } })
    try {
      for (let index = 1; index <= 75; index++) await memory.appendTurn({ user: String(index), assistant: 'saved', threadId: 'a' })
      await memory.appendTurn({ user: 'other thread', assistant: 'saved', threadId: 'b' })
      const target = { ...runtime, adminSnapshot: async () => memory.exportSnapshot() } as unknown as StrataGateRuntime
      const route = '/api/stratagate/memories?namespace=test&kind=blocks&threadId=a&limit=100'
      const verify = async () => {
        const result = await request(route, 'GET', target)
        expect(result.status).toBe(200)
        expect(result.body.items).toHaveLength(75)
        expect(result.body.items.filter((block: any) => block.distanceFromLatest === 0)).toHaveLength(1)
        const core = new Map(memory.getBlockContext('a').map((block) => [block.id, block]))
        for (const block of result.body.items) {
          expect(block.distanceFromLatest).toBe(75 - block.blockIndex)
          if (block.processingStatus === 'ready') {
            expect(block.targetLevel).toBe(core.get(block.id)!.level)
            expect(block.distanceFromLatest).toBe(core.get(block.id)!.age)
          }
        }
        return result.body.items
      }
      const before = await verify()
      const paged = await request(`${route}&offset=64`, 'GET', target)
      expect(paged.body.items.map((block: any) => block.distanceFromLatest)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0])
      const id = memory.listBlocks()[1]!.id
      await memory.expandBlock(id, 3, 'user')
      expect((await verify()).find((block: any) => block.id === id).targetLevel).toBe(3)
      failures.clear()
      for (const block of memory.listBlocks().filter((block) => block.processingStatus === 'pending').reverse()) await memory.retryBlockSummary(block.id)
      const after = await verify()
      for (const block of before.filter((block: any) => block.processingStatus === 'ready' && block.id !== id)) {
        expect(after.find((item: any) => item.id === block.id).targetLevel).toBe(block.targetLevel)
      }
      expect(after.find((block: any) => block.id === id).targetLevel).toBe(3)
    } finally { await memory.close() }
  })

  it('keeps failed optional directory metadata unknown without breaking other overview state', async () => {
    let reads = 0
    const state = { ...snapshot, get memoryTopicState() {
      if (++reads > 1) throw new Error('controlled directory metadata failure')
      return snapshot.memoryTopicState
    } }
    const target = { ...runtime, adminSnapshot: async () => state } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/overview', 'GET', target)
    expect(result.status).toBe(200)
    expect(result.body.namespaces[0]).toMatchObject({ topicDirectoryRevision: null, topicDirectoryReadError: true, blocks: 1 })
  })

  it.each([false, true])('keeps retry state and extraction coverage truthful (terminal=%s) without mutating jobs', async (terminal) => {
    const state = structuredClone(snapshot)
    state.summaryJobs = [{ blockId: 'blk_1', status: 'failed', attempts: terminal ? 3 : 1,
      lastError: 'isolated injected failure', nextRetryAt: terminal ? null : '2026-10-22T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z' }]
    state.extractionJobs = [{ ...state.summaryJobs[0]!, status: 'failed' }]
    state.blocks[0]!.processingStatus = 'pending'
    delete state.blocks[0]!.l0Title
    delete state.blocks[0]!.l1Summary
    const before = JSON.stringify(state)
    const namespace = 'isolated:retry-state'
    const target = { adminNamespaces: async () => [namespace], adminSnapshot: async (key: string) => key === namespace ? state : null,
      adminSnapshotEntries: async () => [{ namespace, revision: 1, snapshot: state }], adminWorkspaceName: () => 'Isolated' } as unknown as StrataGateRuntime
    const dashboard = await request('/api/stratagate/dashboard?namespace=' + namespace, 'GET', target)
    const row = dashboard.body.overview.namespaces[0]
    const summaryDetail = (terminal ? row.failedJobDetails : row.processingJobDetails).find((job: any) => job.kind === 'block-summary')
    expect(summaryDetail.blockDetails[0].rawAvailable).toBe(true)
    expect(row.failedJobDetails.some((job: any) => job.kind === 'block-summary')).toBe(terminal)
    expect(row.longTermExtractionGap).toBe(terminal)
    expect(row.taskStatus.blockSummary).toMatchObject({ terminalFailed: terminal ? 1 : 0, retryable: terminal ? 0 : 1 })
    const block = dashboard.body.data.blocks[0]
    expect(block.summaryJob.state).toBe(terminal ? 'terminal-failed' : 'retryable')
    expect(block.status).toBe(terminal ? 'failed' : 'processing')
    expect(block.rawAvailable).toBe(true)
    expect(dashboard.body.data.events).toHaveLength(snapshot.events.length)
    const source = await request('/api/stratagate/sources?namespace=' + namespace + '&blockId=blk_1', 'GET', target)
    expect(source.body.messages[0].id).toBe('msg_1')
    expect(source.body.messages[0].content).not.toContain('super-secret-value')
    await request('/api/stratagate/overview', 'GET', target)
    expect(JSON.stringify(state)).toBe(before)
    // Recovered work and removed source data change only their matching notice.
    state.blocks[0]!.l5Raw = []
    if (terminal) {
      const noRaw = await request('/api/stratagate/dashboard?namespace=' + namespace, 'GET', target)
      expect(noRaw.body.data.blocks[0].rawAvailable).toBe(false)
      expect(noRaw.body.overview.namespaces[0].failedJobDetails.find((job: any) => job.kind === 'block-summary').blockDetails[0].rawAvailable).toBe(false)
      expect(noRaw.body.data.blocks[0].summaryJob.state).toBe('terminal-failed')
    }
    state.extractionJobs[0]!.status = 'succeeded'
    state.summaryJobs[0]!.status = 'succeeded'
    const restored = await request('/api/stratagate/dashboard?namespace=' + namespace, 'GET', target)
    expect(restored.body.overview.namespaces[0].longTermExtractionGap).toBe(false)
  })

  it('does not infer extraction gaps from orphan jobs or another workspace, and propagates read failures', async () => {
    const orphan = await request('/api/stratagate/overview')
    expect(orphan.body.namespaces[0].longTermExtractionGap).toBe(false)
    const unavailable = { adminNamespaces: async () => ['isolated'], adminSnapshot: async () => { throw new Error('isolated database read unavailable') } } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/overview', 'GET', unavailable)
    expect(result.status).toBe(500)
    expect(result.body.error).toContain('isolated database read unavailable')
    expect(result.body.namespaces).toBeUndefined()
  })

  it.each(['running', 'failed'] as const)('counts Agent Events in current graph progress (%s)', async (status) => {
    const agentEvents = ['agent-1', 'agent-2'].map((id) => ({ ...snapshot.events[0]!, id }))
    const graphSnapshot = {
      ...snapshot, events: [], agentEvents, graphNodes: [], summaryJobs: [], extractionJobs: [],
      graphProjectionJobs: [
        { ...snapshot.graphProjectionJobs[0]!, sourceEventIds: ['agent-1'] },
        { ...snapshot.graphProjectionJobs[0]!, id: 'agent-job-2', sourceEventIds: ['agent-2'], status, attempts: 3, nextRetryAt: null },
      ],
    }
    const agentRuntime = {
      adminNamespaces: async () => ['dsh:project:agent'], adminSnapshot: async () => graphSnapshot,
      adminWorkspaceName: () => 'Agent only', adminAgentMemoryRetrievalWeight: () => 0,
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/overview', 'GET', agentRuntime)
    const graph = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Aagent&kind=graph', 'GET', agentRuntime)
    const expected = { projected: 1, total: 2, state: status === 'running' ? 'processing' : 'failed', complete: false }
    expect(result.body.namespaces[0].graphMigration).toMatchObject(expected)
    expect(graph.body.migration).toEqual(result.body.namespaces[0].graphMigration)
  })

  it.each((['forgotten', 'archived'] as const).flatMap(status => (['failed', 'running', 'pending'] as const).map(jobStatus => ({ status, jobStatus }))))('excludes retained $jobStatus jobs whose ordinary and Agent sources are all $status', async ({ status, jobStatus }) => {
    const historicalSnapshot = {
      ...snapshot, events: [{ ...snapshot.events[0]!, status }],
      agentEvents: [{ ...snapshot.events[0]!, id: 'agent-history', status }],
      summaryJobs: [], extractionJobs: [],
      graphProjectionJobs: [{ ...snapshot.graphProjectionJobs[0]!, sourceEventIds: ['evt_1', 'agent-history'],
        status: jobStatus, attempts: jobStatus === 'failed' ? 3 : 1, lastError: 'old failure', nextRetryAt: null }],
    }
    const historyRuntime = { adminNamespaces: async () => ['dsh:project:history'], adminSnapshot: async () => historicalSnapshot,
      adminWorkspaceName: () => 'History', adminSnapshotEntries: async () => [{ namespace: 'dsh:project:history', revision: 1, snapshot: historicalSnapshot }],
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/dashboard', 'GET', historyRuntime)
    expect(result.status).toBe(200)
    expect(result.body.processing).toBe(false)
    const row = result.body.overview.namespaces[0]
    expect(row).toMatchObject({ failedJobs: 0, processingJobs: 0, failedJobDetails: [], processingJobDetails: [],
      taskStatus: { graphProjection: { terminalFailed: 0 } }, graphMigration: { total: 0, projected: 0, failed: 0, complete: true, state: 'complete' } })
    expect(result.body.data.graph.migration).toEqual(row.graphMigration)
    expect(historicalSnapshot.graphProjectionJobs[0]!.status).toBe(jobStatus)
  })

  it('hides a real retained terminal failure after forgetEvent and shows it again after restoreEvent without mutating the job', async () => {
    let now = new Date('2026-10-13T00:00:00.000Z')
    const memory = StrataGate.inMemory({ blockTurnSize: 1, now: () => now,
      summarizer: async () => ({ l0Title: 'fixture', l0Tags: [], l1Summary: 'fixture', l2Keypoints: [], shouldExtract: false }),
      graphEnabled: true, graphProjector: async () => ({ reason: 'unused', nodes: [], edges: [] }),
    })
    try {
      await memory.appendTurn({ user: 'Synthetic graph source', assistant: 'saved' })
      const block = memory.listBlocks()[0]!
      const event = await memory.addEvent({ title: 'Synthetic event', summary: 'fixture', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
      for (let attempt = 0; attempt < 3; attempt++) {
        const claim = await memory.claimNextGraphProjection()
        expect(claim).not.toBeNull()
        await memory.failGraphProjection(claim!.jobId, new Error('Synthetic permanent failure'))
        now = new Date(now.getTime() + 60_000)
      }
      const retainedJob = structuredClone(memory.listGraphProjectionJobs()[0]!)
      expect(retainedJob).toMatchObject({ status: 'failed', attempts: 3, nextRetryAt: null })
      const liveRuntime = { adminNamespaces: async () => ['dsh:project:real-forget'], adminSnapshot: async () => memory.exportSnapshot(), adminWorkspaceName: () => 'Fixture' } as unknown as StrataGateRuntime
      const active = await request('/api/stratagate/overview', 'GET', liveRuntime)
      expect(active.body.namespaces[0]).toMatchObject({ failedJobs: 1, graphMigration: { failed: 1, state: 'failed' } })
      await memory.forgetEvent(event.id)
      const frozenBeforeRead = memory.exportSnapshot()
      const forgotten = await request('/api/stratagate/overview', 'GET', liveRuntime)
      const graph = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Areal-forget&kind=graph', 'GET', liveRuntime)
      expect(forgotten.body.namespaces[0]).toMatchObject({ failedJobs: 0, failedJobDetails: [], graphMigration: { failed: 0, total: 0, complete: true } })
      expect(graph.body.migration).toEqual(forgotten.body.namespaces[0].graphMigration)
      expect(memory.exportSnapshot()).toEqual(frozenBeforeRead)
      await memory.restoreEvent(event.id)
      const restored = await request('/api/stratagate/overview', 'GET', liveRuntime)
      expect(restored.body.namespaces[0]).toMatchObject({ failedJobs: 1, graphMigration: { total: 1, failed: 1, state: 'failed' } })
      expect(memory.listGraphProjectionJobs()[0]).toEqual(retainedJob)
    } finally { await memory.close() }
  })

  it('intersects projected IDs with live sources and keeps mixed-source failures current', async () => {
    const mixedSnapshot = {
      ...snapshot, events: [{ ...snapshot.events[0]!, id: 'old', status: 'forgotten' as const }, { ...snapshot.events[0]!, id: 'live' }],
      summaryJobs: [], extractionJobs: [],
      graphProjectionJobs: [{ ...snapshot.graphProjectionJobs[0]!, sourceEventIds: ['old', 'missing'] },
        { ...snapshot.graphProjectionJobs[0]!, id: 'mixed', sourceEventIds: ['old', 'live'], status: 'failed' as const, attempts: 3, nextRetryAt: null }],
    }
    const mixedRuntime = { adminNamespaces: async () => ['dsh:project:mixed'], adminSnapshot: async () => mixedSnapshot, adminWorkspaceName: () => 'Mixed' } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/overview', 'GET', mixedRuntime)
    expect(result.body.namespaces[0]).toMatchObject({ failedJobs: 1, graphMigration: { projected: 0, total: 1, failed: 1, state: 'failed' } })
    const graph = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Amixed&kind=graph', 'GET', mixedRuntime)
    expect(graph.body.migration).toEqual(result.body.namespaces[0].graphMigration)
  })

  it('returns an empty Dashboard before any workspace memory exists', async () => {
    const emptyRuntime = { adminSnapshotEntries: async () => [], adminDataDirectory: () => 'fixture', adminWorkspaceName: () => '' } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/dashboard', 'GET', emptyRuntime)
    expect(result).toMatchObject({ status: 200, body: { namespace: null, overview: { namespaces: [] }, data: null, processing: false } })
  })

  it('keeps an unknown requested workspace empty instead of falling back to existing memory', async () => {
    const existing = { adminSnapshotEntries: async () => [{ namespace: 'dsh:project:existing', revision: 1, snapshot }],
      adminDataDirectory: () => 'fixture', adminWorkspaceName: () => 'Existing' } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Anew', 'GET', existing)
    expect(result).toMatchObject({ status: 200, body: { namespace: 'dsh:project:new', data: null, overview: { namespaces: [{ namespace: 'dsh:project:existing' }] } } })
  })

  it('exposes optional Event metadata while keeping legacy API cards unchanged', async () => {
    const copy = structuredClone(snapshot);
    copy.events[0]!.catalogHints = ['工作方式', '包管理'];
    copy.events[0]!.extractorVersion = 2;
    const metadataRuntime = { ...runtime, adminSnapshot: async () => copy } as unknown as StrataGateRuntime;
    const url = '/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=events&q=pnpm';
    const current = await request(url, 'GET', metadataRuntime);
    expect(current.status).toBe(200);
    expect(current.body.items[0]).toMatchObject({ catalogHints: ['工作方式', '包管理'], extractorVersion: 2 });
    const legacy = await request(url);
    expect(legacy.status).toBe(200);
    expect(legacy.body.items[0]).not.toHaveProperty('catalogHints');
    expect(legacy.body.items[0]).not.toHaveProperty('extractorVersion');
  });
  it('reports and opens only the configured StrataGate data directory', async () => {
    const opened: string[] = []
    const storageRuntime = {
      adminDataDirectory: () => 'C:\\Users\\tester\\.dsh\\stratagate',
      adminOpenDataDirectory: async () => {
        const path = 'C:\\Users\\tester\\.dsh\\stratagate'
        opened.push(path)
        return { opened: true, path }
      },
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/storage/open-directory', 'POST', storageRuntime)
    expect(result).toMatchObject({ status: 200, body: { opened: true, path: 'C:\\Users\\tester\\.dsh\\stratagate' } })
    expect(opened).toEqual(['C:\\Users\\tester\\.dsh\\stratagate'])
    const rejected = await request('/api/stratagate/storage/open-directory?path=C%3A%5Cother', 'GET', storageRuntime)
    expect(rejected.status).toBe(405)
  })

  it('reads and saves local feedback drafts through the feedback route', async () => {
    const calls: unknown[] = []
    const feedbackRuntime = {
      adminFeedbackDraft: (namespace: string) => ({ namespace, draft: { title: 'Existing', description: 'Saved locally.' } }),
      adminSaveFeedbackDraft: (namespace: string, draft: unknown) => {
        calls.push({ namespace, draft })
        return { namespace, draft }
      },
    } as unknown as StrataGateRuntime
    const read = await request('/api/stratagate/feedback?namespace=dsh%3Aproject%3Atest', 'GET', feedbackRuntime)
    expect(read).toMatchObject({ status: 200, body: { namespace: 'dsh:project:test', draft: { title: 'Existing' } } })

    const saved = await request('/api/stratagate/feedback', 'PUT', feedbackRuntime, {
      namespace: 'dsh:project:test',
      title: 'Edited title',
      bodyMarkdown: '## 问题描述\n\nEdited locally.',
      unrelated: 'ignored',
    })
    expect(saved.status).toBe(200)
    expect(calls).toEqual([{ namespace: 'dsh:project:test', draft: {
      title: 'Edited title',
      bodyMarkdown: '## 问题描述\n\nEdited locally.',
    } }])
  })

  it('lists agent-recorded memories through a read-only route', async () => {
    const calls: Array<unknown> = []
    const agentRuntime = {
      adminAgentMemories: async (options: unknown) => {
        calls.push(options)
        return {
          items: [{ id: 'evt_1', sessionId: 's1', content: '用户偏好 pnpm。', status: 'active', weight: 1 }],
          total: 1,
        }
      },
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/agent-memories?session=s1&includeArchived=true', 'GET', agentRuntime)
    expect(result).toMatchObject({ status: 200, body: { total: 1, items: [{ id: 'evt_1', status: 'active' }] } })
    const filtered = await request('/api/stratagate/agent-memories', 'GET', agentRuntime)
    expect(filtered.status).toBe(200)
    expect(calls[0]).toEqual({ sessionId: 's1', includeArchived: true })
    expect(calls[1]).toEqual({})
    const rejected = await request('/api/stratagate/agent-memories', 'POST', agentRuntime, { sessionId: 's1' })
    expect(rejected.status).toBe(405)
    const unknown = await request('/api/stratagate/agent-memories-extra', 'GET', agentRuntime)
    expect(unknown.status).toBe(404)
  })

  it('supports preview, commit, and undo through the import route', async () => {
    const received: unknown[] = []
    const importRuntime = {
      adminPreviewExternalMemory: async (namespace: string, text: string) => {
        received.push({ operation: 'preview', namespace, text }); return { jobId: 'job-1', status: 'processing' }
      },
      adminExternalMemoryStatus: async (namespace: string, jobId?: string) => {
        received.push({ operation: 'status', namespace, jobId }); return { jobId: 'job-1', status: 'processing' }
      },
      adminRetryExternalMemory: async (namespace: string, jobId: string) => {
        received.push({ operation: 'retry', namespace, jobId }); return { jobId, status: 'processing' }
      },
      adminAbandonExternalMemory: async (namespace: string, jobId: string) => {
        received.push({ operation: 'abandon', namespace, jobId }); return { jobId, status: 'abandoned' }
      },
      adminCommitExternalMemory: async (namespace: string, jobId: string, choices: Array<{ index: number; action: string }>) => {
        received.push({ operation: 'commit', namespace, jobId, choices }); return { importedCount: 2, sourceBlockId: 'blk_import' }
      },
      adminUndoExternalMemory: async (namespace: string, sourceBlockId: string) => {
        received.push({ operation: 'undo', namespace, sourceBlockId }); return { removedEventIds: ['evt_1'] }
      },
    } as unknown as StrataGateRuntime
    const preview = await request('/api/stratagate/import', 'POST', importRuntime, {
      operation: 'preview', namespace: 'dsh:project:test',
      text: '{"schemaVersion":"stratagate.external-memory.v2","candidates":[]}',
    })
    const status = await request('/api/stratagate/import', 'POST', importRuntime, {
      operation: 'status', namespace: 'dsh:project:test', jobId: 'job-1',
    })
    const getStatus = await request('/api/stratagate/import?operation=status&namespace=dsh%3Aproject%3Atest&jobId=job-1', 'GET', importRuntime)
    const commit = await request('/api/stratagate/import', 'POST', importRuntime, {
      operation: 'commit', namespace: 'dsh:project:test', jobId: 'job-1', choices: [{ index: 1, action: 'CONFLICT' }],
    })
    const undo = await request('/api/stratagate/import', 'POST', importRuntime, {
      operation: 'undo', namespace: 'dsh:project:test', sourceBlockId: 'blk_import',
    })
    const abandon = await request('/api/stratagate/import', 'POST', importRuntime, {
      operation: 'abandon', namespace: 'dsh:project:test', jobId: 'job-1',
    })
    expect(preview).toMatchObject({ status: 200, body: { jobId: 'job-1', status: 'processing' } })
    expect(status).toMatchObject({ status: 200, body: { jobId: 'job-1', status: 'processing' } })
    expect(getStatus).toMatchObject({ status: 200, body: { jobId: 'job-1', status: 'processing' } })
    expect(commit).toMatchObject({ status: 200, body: { importedCount: 2 } })
    expect(undo).toMatchObject({ status: 200, body: { removedEventIds: ['evt_1'] } })
    expect(abandon).toMatchObject({ status: 200, body: { status: 'abandoned' } })
    expect(received).toHaveLength(6)
  })

  it('serves the complete external memory export prompt', async () => {
    const result = await request('/api/stratagate/import')
    expect(result).toMatchObject({ status: 200, body: { schemaVersion: 'stratagate.external-memory.v2' } })
    expect(result.body.prompt).toContain('一、记忆类型')
    expect(result.body.prompt).toContain('sourceType')
    expect(result.body.prompt).toContain('如果没有符合条件的长期记忆，请输出')
  })

  it('does not label a block without an extraction job as actively processing', async () => {
    const result = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Awaiting&kind=blocks', 'GET', waitingRuntime)
    expect(result.body.items[0]).toMatchObject({ status: 'waiting', eventExtraction: null })
    const skipped = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Askipped&kind=blocks', 'GET', skippedRuntime)
    expect(skipped.body.items[0]).toMatchObject({ status: 'organized', eventExtraction: null })
  })

  it('reports Summary jobs in overview and Block processing state', async () => {
    const pendingBlock = {
      ...snapshot.blocks[0]!,
      processingStatus: 'pending' as const,
      shouldExtract: undefined,
      l0Title: undefined,
      l0Tags: undefined,
      l1Summary: undefined,
      l2Keypoints: undefined,
    }
    const summaryFailure = 'Summary model timed out'
    let retriedBlock: { namespace: string; blockId: string } | null = null
    const summaryRuntime = {
      adminNamespaces: async () => ['dsh:project:summary'],
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [pendingBlock],
        summaryJobs: [{
          blockId: 'blk_1', status: 'failed' as const, attempts: 3, lastError: summaryFailure,
          nextRetryAt: null, updatedAt: '2026-08-18T00:03:00.000Z',
        }],
        extractionJobs: [],
        graphProjectionJobs: [],
      }),
      adminWorkspaceName: () => 'Summary workspace',
      adminRetryBlockSummary: async (namespace: string, blockId: string) => {
        retriedBlock = { namespace, blockId }
        return { blockId, ready: true, processingStatus: 'ready', summaryJob: { status: 'succeeded' } }
      },
    } as unknown as StrataGateRuntime

    const overview = await request('/api/stratagate/overview', 'GET', summaryRuntime)
    expect(overview.body.namespaces[0]).toMatchObject({
      failedJobs: 1,
      processingJobs: 0,
      taskStatus: {
        blockSummary: { processing: 0, terminalFailed: 1 },
        eventExtraction: { processing: 0, terminalFailed: 0 },
        graphProjection: { processing: 0, terminalFailed: 0 },
      },
      failedJobDetails: [{
        id: 'blk_1', kind: 'block-summary', attempts: 3,
        lastError: summaryFailure, lastErrorFull: summaryFailure,
      }],
    })

    const failed = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Asummary&kind=blocks', 'GET', summaryRuntime)
    expect(failed.body.items[0]).toMatchObject({ status: 'failed', processingStatus: 'pending', summaryJob: { status: 'failed' } })

    const retried = await request('/api/stratagate/blocks/retry-summary?namespace=dsh%3Aproject%3Asummary&blockId=blk_1', 'POST', summaryRuntime)
    expect(retried).toMatchObject({ status: 200, body: { blockId: 'blk_1', ready: true, summaryJob: { status: 'succeeded' } } })
    expect(retriedBlock).toEqual({ namespace: 'dsh:project:summary', blockId: 'blk_1' })

    const runningRuntime = {
      ...summaryRuntime,
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [pendingBlock],
        summaryJobs: [{
          blockId: 'blk_1', status: 'running' as const, attempts: 1, lastError: null,
          nextRetryAt: null, updatedAt: '2026-08-18T00:03:00.000Z',
        }],
        extractionJobs: [],
        graphProjectionJobs: [],
      }),
    } as unknown as StrataGateRuntime
    const running = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Asummary&kind=blocks', 'GET', runningRuntime)
    expect(running.body.items[0]).toMatchObject({ status: 'processing', processingStatus: 'pending', summaryJob: { status: 'running' } })
    const runningOverview = await request('/api/stratagate/overview', 'GET', runningRuntime)
    expect(runningOverview.body.namespaces[0]).toMatchObject({
      processingJobs: 1,
      processingJobDetails: [{
        id: 'blk_1', kind: 'block-summary', status: 'running', attempts: 1,
        blockIds: ['blk_1'], turnRange: [1, 4],
        blockDetails: [expect.objectContaining({ sourceId: 'blk_1', turnRange: [1, 4] })],
      }],
    })

    const extractionFailureRuntime = {
      ...summaryRuntime,
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [{ ...pendingBlock, shouldExtract: true }],
        summaryJobs: [{
          blockId: 'blk_1', status: 'succeeded' as const, attempts: 1, lastError: null,
          nextRetryAt: null, updatedAt: '2026-08-18T00:03:00.000Z',
        }],
        extractionJobs: [{
          blockId: 'blk_1', status: 'failed' as const, attempts: 3, lastError: 'Extraction failed',
          nextRetryAt: null, updatedAt: '2026-08-18T00:04:00.000Z',
        }],
        graphProjectionJobs: [],
      }),
    } as unknown as StrataGateRuntime
    const extractionFailure = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Asummary&kind=blocks', 'GET', extractionFailureRuntime)
    expect(extractionFailure.body.items[0]).toMatchObject({ status: 'failed', processingStatus: 'pending', summaryJob: { status: 'succeeded' } })
  })

  it('ignores legacy Element projection jobs and separates terminal extraction and graph failures', async () => {
    const legacyPending = Array.from({ length: 7 }, (_, index) => ({
      id: 'element-legacy-' + index,
      sourceEventIds: ['evt_1'],
      status: 'pending' as const,
      attempts: 0,
      elementIds: [],
      reason: 'legacy',
      lastError: null,
      createdAt: '2026-08-18T00:00:00.000Z',
      updatedAt: '2026-08-18T00:00:00.000Z',
    }))
    const quiet = await request('/api/stratagate/overview', 'GET', {
      adminNamespaces: async () => ['dsh:project:legacy'],
      adminSnapshot: async () => ({
        ...snapshot,
        events: [],
        graphNodes: [],
        graphProjectionJobs: [],
        summaryJobs: [],
        extractionJobs: [],
        elementProjectionJobs: legacyPending,
      }),
      adminWorkspaceName: () => 'Legacy workspace',
    } as unknown as StrataGateRuntime)
    expect(quiet.body.namespaces[0]).toMatchObject({
      failedJobs: 0,
      processingJobs: 0,
      failedJobDetails: [],
      processingJobDetails: [],
      taskStatus: {
        blockSummary: { processing: 0, terminalFailed: 0 },
        eventExtraction: { processing: 0, terminalFailed: 0 },
        graphProjection: { processing: 0, terminalFailed: 0 },
      },
      graphMigration: { projected: 0, total: 0, state: 'complete' },
    })

    const graphFailures = Array.from({ length: 8 }, (_, index) => ({
      ...snapshot.graphProjectionJobs[0]!,
      id: 'graph-terminal-' + index,
      status: 'failed' as const,
      attempts: 3,
      nextRetryAt: null,
      lastError: 'graph failure ' + index,
      nodeIds: [],
      edgeIds: [],
    }))
    const issue = await request('/api/stratagate/overview', 'GET', {
      adminNamespaces: async () => ['dsh:project:issue-55'],
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: snapshot.blocks.map(block => ({ ...block, processingStatus: 'pending' as const })),
        summaryJobs: [],
        extractionJobs: [{
          blockId: 'blk_1', status: 'failed' as const, attempts: 3,
          lastError: 'event extraction failure', nextRetryAt: null,
          updatedAt: '2026-08-18T00:02:00.000Z',
        }],
        graphProjectionJobs: graphFailures,
        elementProjectionJobs: legacyPending,
      }),
      adminWorkspaceName: () => 'Issue 55 workspace',
    } as unknown as StrataGateRuntime)
    expect(issue.body.namespaces[0]).toMatchObject({
      failedJobs: 9,
      processingJobs: 0,
      taskStatus: {
        blockSummary: { terminalFailed: 0 },
        eventExtraction: { terminalFailed: 1 },
        graphProjection: { terminalFailed: 8 },
      },
      graphMigration: { state: 'failed', failed: 8, projected: 0, total: 1 },
    })
    expect(issue.body.namespaces[0].failedJobDetails).toHaveLength(9)
    expect(issue.body.namespaces[0].failedJobDetails.every((job: any) => job.kind !== 'element-projection')).toBe(true)
  })

  it('rejects Block Summary retries while the job is not failed', async () => {
    const retryingRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        summaryJobs: [{
          blockId: 'blk_1', status: 'running' as const, attempts: 1, lastError: null,
          nextRetryAt: null, updatedAt: '2026-08-18T00:04:00.000Z',
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/blocks/retry-summary?namespace=dsh%3Aproject%3Asummary&blockId=blk_1', 'POST', retryingRuntime)
    expect(result).toMatchObject({ status: 409, body: { error: 'Block Summary is running, not failed' } })
  })

  it('retries a specific failed job through the unified endpoint and reports model failures', async () => {
    const calls: Array<{ namespace: string; kind: string; jobId: string }> = []
    const failedSnapshot = {
      ...snapshot,
      blocks: [{ ...snapshot.blocks[0]!, processingStatus: 'pending' as const, threadId: 'thread-retry' }],
      summaryJobs: [],
      extractionJobs: [{
        blockId: 'blk_1', status: 'failed' as const, attempts: 3,
        lastError: 'StrataGate structured model task timed out after 45000ms', nextRetryAt: null,
        updatedAt: '2026-08-18T00:04:00.000Z',
      }],
      graphProjectionJobs: [{
        ...snapshot.graphProjectionJobs[0]!, id: 'gproj_failed', status: 'failed' as const,
        attempts: 2, lastError: 'graph failed', nextRetryAt: '2026-08-18T00:05:00.000Z', nodeIds: [],
      }],
    }
    const retryRuntime = {
      adminSnapshot: async () => failedSnapshot,
      adminRetryJob: async (namespace: string, kind: string, jobId: string) => {
        calls.push({ namespace, kind, jobId })
        if (kind === 'graph-projection') throw new Error('graph timed out again')
        return { kind, jobId, status: 'succeeded' }
      },
    } as unknown as StrataGateRuntime

    const extraction = await request('/api/stratagate/jobs/retry?namespace=dsh%3Aproject%3Atest&kind=event-extraction&jobId=blk_1', 'POST', retryRuntime)
    expect(extraction).toMatchObject({ status: 200, body: { kind: 'event-extraction', jobId: 'blk_1', status: 'succeeded' } })
    const graph = await request('/api/stratagate/jobs/retry?namespace=dsh%3Aproject%3Atest&kind=graph-projection&jobId=gproj_failed', 'POST', retryRuntime)
    expect(graph).toMatchObject({ status: 422, body: { error: 'graph timed out again' } })
    expect(calls).toEqual([
      { namespace: 'dsh:project:test', kind: 'event-extraction', jobId: 'blk_1' },
      { namespace: 'dsh:project:test', kind: 'graph-projection', jobId: 'gproj_failed' },
    ])

    const running = await request('/api/stratagate/jobs/retry?namespace=dsh%3Aproject%3Atest&kind=event-extraction&jobId=blk_1', 'POST', {
      adminSnapshot: async () => ({
        ...failedSnapshot,
        extractionJobs: [{ ...failedSnapshot.extractionJobs[0]!, status: 'running' as const }],
      }),
    } as unknown as StrataGateRuntime)
    expect(running).toMatchObject({ status: 409, body: { error: 'event-extraction job is running, not failed' } })

    const overview = await request('/api/stratagate/overview', 'GET', {
      adminNamespaces: async () => ['dsh:project:test'],
      adminSnapshot: async () => failedSnapshot,
      adminWorkspaceName: () => 'Retry workspace',
    } as unknown as StrataGateRuntime)
    expect(overview.body.namespaces[0]).toMatchObject({
      processingJobs: 1,
      processingJobDetails: [expect.objectContaining({
        kind: 'graph-projection', id: 'gproj_failed', status: 'failed',
        nextRetryAt: '2026-08-18T00:05:00.000Z',
      })],
    })
    expect(overview.body.namespaces[0].failedJobDetails).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'event-extraction', id: 'blk_1', nextRetryAt: null,
        blockIds: ['blk_1'], threadIds: ['thread-retry'], turnRange: [1, 4],
      }),
    ]))
    expect(overview.body.namespaces[0].failedJobDetails).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'graph-projection', id: 'gproj_failed' }),
    ]))
    expect(overview.body.namespaces[0].failedJobDetails).toHaveLength(overview.body.namespaces[0].failedJobs)

    const exhaustedOverview = await request('/api/stratagate/overview', 'GET', {
      adminNamespaces: async () => ['dsh:project:test'],
      adminSnapshot: async () => ({
        ...failedSnapshot,
        graphProjectionJobs: failedSnapshot.graphProjectionJobs.map((job) => ({ ...job, status: 'pending' as const, attempts: 125 })),
      }),
      adminWorkspaceName: () => 'Retry workspace',
    } as unknown as StrataGateRuntime)
    expect(exhaustedOverview.body.namespaces[0]).toMatchObject({ processingJobs: 0, processingJobDetails: [] })

    const finalAttemptOverview = await request('/api/stratagate/overview', 'GET', {
      adminNamespaces: async () => ['dsh:project:test'],
      adminSnapshot: async () => ({
        ...failedSnapshot,
        graphProjectionJobs: failedSnapshot.graphProjectionJobs.map((job) => ({
          ...job, status: 'running' as const, attempts: 3, nextRetryAt: null,
        })),
      }),
      adminWorkspaceName: () => 'Retry workspace',
    } as unknown as StrataGateRuntime)
    expect(finalAttemptOverview.body.namespaces[0]).toMatchObject({
      processingJobs: 1,
      processingJobDetails: [expect.objectContaining({
        kind: 'graph-projection', status: 'running', attempts: 3,
      })],
    })
  })

  it('summarizes namespaces and returns paginated memories', async () => {
    const overview = await request('/api/stratagate/overview')
    const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
    expect(overview.status).toBe(200)
    expect(overview.body).toMatchObject({
      readonly: true,
      settingsWritable: true,
      dataDirectory: 'C:\\Users\\tester\\.dsh\\stratagate',
      pluginVersion: packageVersion,
      namespaces: [{
        workspaceName: 'StrataGate',
        blockTurnSize: 4,
        blockDecayLambda: 0.3,
        events: 1,
        usageReceipts: 1,
        memoryUseCount: 1,
        memoryOverview: expect.objectContaining({
          answeredLast7Days: 0,
          lastRecall: expect.objectContaining({ title: 'Use pnpm' }),
          layers: expect.objectContaining({
            session: expect.objectContaining({ blocks: 1 }),
            longTerm: expect.objectContaining({ events: 1, answers: 1 }),
          }),
        }),
        failedJobs: 0,
        processingJobs: 0,
        failedJobDetails: [],
      }],
    })
    expect(overview.headers['Cache-Control']).toBe('no-store')

    const memories = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=events&q=pnpm')
    expect(memories.body).toMatchObject({
      total: 1,
      items: [{
        id: 'evt_1',
        title: 'Use pnpm',
        relatedElements: [{ id: 'el_1', name: 'pnpm' }],
        weightTrajectory: {
          scale: 'conversation_turn',
          currentTurn: 8,
          currentWeight: 1,
          effectiveAdoptions: 1,
          latestAdoptionTurn: 8,
          turnsSinceLatestAdoption: 0,
          recordedAdoptionTurns: [8],
          historyComplete: true,
          formedTurn: 4,
          points: expect.arrayContaining([
            expect.objectContaining({ turn: 4, weight: 1, kind: 'creation', label: '形成' }),
            expect.objectContaining({ turn: 8, weight: 1, kind: 'adoption', label: '采纳' }),
            expect.objectContaining({ turn: 8, weight: 1, kind: 'current', label: '当前' }),
          ]),
        },
      }],
    })
    expect(memories.body.items[0]).not.toHaveProperty('narrative')
    expect(memories.body.items[0]).not.toHaveProperty('confidence')

    const graph = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=graph')
    expect(graph.body).toMatchObject({
      projectorVersion: 1,
      migration: { projected: 1, total: 1, complete: true },
      nodes: [{ id: 'node_1', name: 'pnpm', supportingEvents: [{ id: 'evt_1' }] }],
      edges: [],
      clusters: [{ label: '未连接节点', nodeIds: ['node_1'] }],
    })

    const blocks = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks')
    expect(blocks.body).toMatchObject({
      activeThreadId: '__legacy__',
      conversations: [{ id: '__legacy__', label: '历史对话', blocks: 1 }],
      openBlock: { turnRange: null, status: 'open' },
      items: [{
        id: 'blk_1',
        blockIndex: 1,
        currentLevel: 5,
        compressionPercent: 100,
        distanceFromLatest: 0,
        expansionSource: null,
        processingStatus: 'ready',
        status: 'organized',
        eventExtraction: { status: 'succeeded' },
        relatedEvents: [{ id: 'evt_1' }],
        relatedNodes: [{ id: 'node_1' }],
      }],
    })
    expect(blocks.body.blockTurnSize).toBe(4)
    expect(blocks.body.items[0].currentTokens).toBe(blocks.body.items[0].l5Tokens)
    expect(blocks.body.items[0].layerTokens).toHaveLength(6)
    expect(blocks.body.items[0].layerTokens.find(({ level }: { level: number }) => level === 5)).toMatchObject({ percentOfL5: 100 })
  })

  it('filters the complete Event timeline before pagination', async () => {
    const events = Array.from({ length: 100 }, (_, index) => {
      const position = index + 1
      const timestamp = new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString()
      const target = position === 80
      return {
        ...snapshot.events[0]!,
        id: `evt_${String(position).padStart(3, '0')}`,
        title: target ? 'Needle Event' : `Ordinary Event ${position}`,
        summary: target ? 'Only this later-page Event matches.' : 'Ordinary timeline entry.',
        temporal: target
          ? { mentionedAt: timestamp, participantNodeIds: ['node_target'], eventType: 'incident', status: 'ongoing' as const }
          : { happenedStart: timestamp, participantNodeIds: ['node_other'], eventType: 'decision', status: 'occurred' as const },
        createdAt: timestamp,
        updatedAt: timestamp,
      }
    })
    const pagedRuntime = {
      adminSnapshot: async () => ({ ...snapshot, events }),
    } as unknown as StrataGateRuntime
    const base = '/api/stratagate/memories?namespace=timeline&kind=events&timeline=true&limit=40'

    const firstPage = await request(`${base}&offset=0`, 'GET', pagedRuntime)
    expect(firstPage.body).toMatchObject({ total: 100, offset: 0, limit: 40 })
    expect(firstPage.body.items).toHaveLength(40)
    expect(firstPage.body.items.map(({ id }: { id: string }) => id)).not.toContain('evt_080')

    const search = await request(`${base}&offset=0&q=Needle%20Event`, 'GET', pagedRuntime)
    expect(search.body).toMatchObject({ total: 1, offset: 0, items: [{ id: 'evt_080' }] })

    const filters = [
      'eventType=incident',
      'participant=node_target',
      'eventStatus=ongoing',
      'time=unknown',
    ]
    for (const filter of filters) {
      const result = await request(`${base}&offset=0&${filter}`, 'GET', pagedRuntime)
      expect(result.body).toMatchObject({ total: 1, offset: 0, items: [{ id: 'evt_080' }] })
    }

    const cleared = await request(`${base}&offset=0`, 'GET', pagedRuntime)
    expect(cleared.body).toMatchObject({ total: 100, offset: 0, limit: 40 })
    expect(cleared.body.items).toHaveLength(40)
    expect(cleared.body.items[0].id).toBe('evt_001')
  })

  it('serves one revision-aware dashboard snapshot and returns 304 when unchanged', async () => {
    const first = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest')
    expect(first).toMatchObject({
      status: 200,
      body: {
        namespace: 'dsh:project:test',
        revision: 7,
        processing: false,
        data: {
          events: [{ id: 'evt_1' }],
          graph: { nodes: [{ id: 'node_1' }] },
          blocks: [{ id: 'blk_1' }],
          audit: [{ id: 'dsh:s1:tool:c1' }],
          pagination: {
            events: { total: 1, offset: 0, limit: 40 },
            blocks: { total: 1, offset: 0, limit: 40 },
            audit: { total: 1, offset: 0, limit: 100 },
          },
        },
      },
    })
    expect(first.headers.ETag).toMatch(/^"[A-Za-z0-9_-]+"$/)
    expect(first.headers['Cache-Control']).toBe('private, no-cache')

    const unchanged = await request(
      '/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest',
      'GET',
      runtime,
      undefined,
      { 'if-none-match': first.headers.ETag! },
    )
    expect(unchanged).toMatchObject({ status: 304, body: null, headers: { ETag: first.headers.ETag } })
  })

  it('builds Event weight trajectories from real adoption receipts and the core weight function', async () => {
    const trajectoryRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        currentTurn: 12,
        events: [{
          ...snapshot.events[0]!,
          weight: { ...snapshot.events[0]!.weight, mentionCount: 3, lastAdoptedTurn: 10, lastRetrievedAt: '2026-08-18T00:04:00.000Z' },
        }],
        usageReceipts: [
          { ...snapshot.usageReceipts[0]!, id: 'use-1', audit: { ...snapshot.usageReceipts[0]!.audit, turn: 5 } },
          { ...snapshot.usageReceipts[0]!, id: 'use-2', audit: { ...snapshot.usageReceipts[0]!.audit, turn: 10 } },
        ],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=trajectory&kind=events', 'GET', trajectoryRuntime)
    const trajectory = result.body.items[0].weightTrajectory
    expect(trajectory).toMatchObject({
      scale: 'conversation_turn',
      currentTurn: 12,
      effectiveAdoptions: 2,
      floorWeight: 0,
      criticality: 'routine',
      latestAdoptionTurn: 10,
      turnsSinceLatestAdoption: 2,
      recordedAdoptionTurns: [5, 10],
      historyComplete: true,
      adoptionHistoryComplete: true,
      adoptionHistory: [
        { createdAt: '2026-08-18T00:01:00.000Z', sessionId: 's1', turn: 5 },
        { createdAt: '2026-08-18T00:01:00.000Z', sessionId: 's1', turn: 10 },
      ],
    })
    expect(trajectory.points).toContainEqual(expect.objectContaining({ turn: 5, weight: 1, kind: 'adoption' }))
    expect(trajectory.points).toContainEqual(expect.objectContaining({ turn: 10, weight: 1, kind: 'adoption', label: '采纳' }))
    expect(trajectory.segments).toEqual(expect.arrayContaining([expect.objectContaining({ certainty: 'known' })]))
    expect(trajectory.points.find((point: { turn: number; kind: string }) => point.turn === 10 && point.kind === 'sample').weight).toBeLessThan(1)
    expect(trajectory.currentWeight).toBeLessThan(1)
  })

  it('keeps the adoption count but hides incomplete legacy receipt history', async () => {
    const legacyReceiptRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        events: [{
          ...snapshot.events[0]!,
          weight: { ...snapshot.events[0]!.weight, mentionCount: 2, lastAdoptedTurn: 8 },
        }],
        usageReceipts: [{
          ...snapshot.usageReceipts[0]!,
          audit: { turn: 8 },
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=legacy-receipt&kind=events', 'GET', legacyReceiptRuntime)
    expect(result.body.items[0].weightTrajectory).toMatchObject({
      effectiveAdoptions: 1,
      adoptionHistoryComplete: false,
      adoptionHistory: [],
    })
  })

  it('does not turn a retrieval timestamp into a weight reinforcement node', async () => {
    const retrievalOnlyRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        currentTurn: 8,
        events: [{
          ...snapshot.events[0]!,
          weight: { ...snapshot.events[0]!.weight, mentionCount: 1, lastAdoptedTurn: 4, lastRetrievedAt: '2026-08-18T00:04:00.000Z' },
        }],
        usageReceipts: [],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=retrieval-only&kind=events', 'GET', retrievalOnlyRuntime)
    const trajectory = result.body.items[0].weightTrajectory
    expect(trajectory).toMatchObject({ effectiveAdoptions: 0, recordedAdoptionTurns: [], lastRetrievedAt: '2026-08-18T00:04:00.000Z' })
    expect(trajectory.currentWeight).toBeLessThan(1)
    expect(trajectory.points.some((point: { kind: string }) => point.kind === 'adoption')).toBe(false)
  })

  it('uses a dashed bounded trend for a migrated Event with a delayed legacy weight anchor', async () => {
    const legacy = structuredClone(snapshot);
    legacy.usageReceipts = [];
    legacy.events[0]!.weight.mentionCount = 1;
    legacy.events[0]!.weight.lastAdoptedTurn = 6;
    const before = structuredClone(legacy);
    const result = await request('/api/stratagate/memories?namespace=legacy-anchor&kind=events', 'GET', {
      adminSnapshot: async () => legacy,
    } as unknown as StrataGateRuntime);
    const trajectory = result.body.items[0].weightTrajectory;
    expect(trajectory.historyComplete).toBe(false);
    expect(trajectory.segments).toEqual(expect.arrayContaining([
      expect.objectContaining({ certainty: 'incomplete' }),
    ]));
    expect(trajectory.points).toContainEqual(expect.objectContaining({ turn: 4, weight: 1, kind: 'creation', label: '形成' }));
    expect(trajectory.points).toContainEqual(expect.objectContaining({ turn: 8, weight: Math.exp(-0.015 * 2), kind: 'current', label: '当前' }));
    expect(trajectory.segments.flatMap(({ points }: { points: Array<{ weight: number }> }) => points).every(({ weight }: { weight: number }) => weight >= 0 && weight <= 1)).toBe(true);
    expect(legacy).toEqual(before);
  });

  it('uses snapshot.eventDecayLambda when sampling the Event weight trajectory', async () => {
    const custom = structuredClone(snapshot);
    custom.eventDecayLambda = 0.05;
    custom.usageReceipts = [];
    custom.events[0]!.weight.mentionCount = 1;
    custom.events[0]!.weight.lastAdoptedTurn = 4;
    const result = await request('/api/stratagate/memories?namespace=custom-decay&kind=events', 'GET', {
      adminSnapshot: async () => custom,
    } as unknown as StrataGateRuntime);
    expect(result.body.items[0].weightTrajectory.currentWeight).toBeCloseTo(Math.exp(-0.05 * 4), 12);
  });

  it('draws every confirmed adoption and a solid tail when older adoption turns are missing', async () => {
    const partial = structuredClone(snapshot)
    partial.currentTurn = 14
    partial.events[0]!.weight = { ...partial.events[0]!.weight, mentionCount: 4, lastAdoptedTurn: 11, floorWeight: 0.3 }
    partial.usageReceipts = [{ ...partial.usageReceipts[0]!, id: 'known-6', audit: { ...partial.usageReceipts[0]!.audit, turn: 6 } }]
    const result = await request('/api/stratagate/memories?namespace=partial-history&kind=events', 'GET', {
      adminSnapshot: async () => partial,
    } as unknown as StrataGateRuntime)
    const trajectory = result.body.items[0].weightTrajectory
    expect(trajectory).toMatchObject({ historyComplete: false, latestAdoptionTurn: 11, recordedAdoptionTurns: [6] })
    expect(trajectory.points).toEqual(expect.arrayContaining([
      expect.objectContaining({ turn: 6, weight: 1, kind: 'adoption' }),
      expect.objectContaining({ turn: 11, weight: 1, kind: 'adoption' }),
      expect.objectContaining({ turn: 14, kind: 'current' }),
    ]))
    expect(trajectory.points.some((point: { kind: string; turn: number }) => point.kind === 'adoption' && ![6, 11].includes(point.turn))).toBe(false)
    expect(trajectory.segments.some(({ certainty }: { certainty: string }) => certainty === 'incomplete')).toBe(true)
    expect(trajectory.segments.at(-1)).toMatchObject({ certainty: 'known' })
    expect(trajectory.segments.flatMap(({ points }: { points: Array<{ weight: number }> }) => points).every(({ weight }: { weight: number }) => weight >= .3 && weight <= 1)).toBe(true)
  })

  it('merges multiple adoptions in the same turn into one trajectory node', async () => {
    const sameTurn = structuredClone(snapshot)
    sameTurn.events[0]!.weight = { ...sameTurn.events[0]!.weight, mentionCount: 3, lastAdoptedTurn: 8 }
    sameTurn.usageReceipts = [
      { ...sameTurn.usageReceipts[0]!, id: 'same-1' },
      { ...sameTurn.usageReceipts[0]!, id: 'same-2' },
    ]
    const result = await request('/api/stratagate/memories?namespace=same-turn&kind=events', 'GET', {
      adminSnapshot: async () => sameTurn,
    } as unknown as StrataGateRuntime)
    const adoptionNodes = result.body.items[0].weightTrajectory.points.filter((point: { kind: string }) => point.kind === 'adoption')
    expect(adoptionNodes).toEqual([expect.objectContaining({ turn: 8, adoptionCount: 2, label: '采纳 ×2' })])
  })

  it('preserves trajectory JSON order when formation, adoption and current turn coincide at zero', async () => {
    const initial = structuredClone(snapshot)
    initial.currentTurn = 0
    initial.events[0]!.formedTurn = 0
    initial.events[0]!.weight.lastAdoptedTurn = 0
    initial.usageReceipts[0]!.audit!.turn = 0
    initial.usageReceipts.push({ ...initial.usageReceipts[0]!, id: 'unrelated', eventIds: ['evt_2'] })
    const result = await request('/api/stratagate/memories?namespace=initial&kind=events', 'GET', {
      adminSnapshot: async () => initial,
    } as unknown as StrataGateRuntime)
    const creation = { turn: 0, weight: 1, kind: 'creation', label: '形成' }
    const adoption = { turn: 0, weight: 1, kind: 'adoption', adoptionCount: 1, label: '采纳' }
    const current = { turn: 0, weight: 1, kind: 'current', label: '当前' }
    expect(JSON.stringify(result.body.items[0].weightTrajectory)).toBe(JSON.stringify({
      scale: 'conversation_turn',
      formedTurn: 0,
      trajectoryStartTurn: 0,
      formationTurnSource: 'formedTurn',
      currentTurn: 0,
      currentWeight: 1,
      effectiveAdoptions: 1,
      floorWeight: 0,
      criticality: 'routine',
      latestAdoptionTurn: 0,
      turnsSinceLatestAdoption: 0,
      lastRetrievedAt: null,
      recordedAdoptionTurns: [0],
      historyComplete: true,
      adoptionHistoryComplete: true,
      adoptionHistory: [{
        receiptId: 'dsh:s1:tool:c1', createdAt: '2026-08-18T00:01:00.000Z', sessionId: 's1',
        turn: 0, relativeTurn: 0, evidenceRefs: ['event:evt_1'],
      }],
      segments: [{ certainty: 'known', points: [creation, adoption] }, { certainty: 'known', points: [current] }],
      points: [creation, adoption, current],
      note: '采纳轮次来自真实使用回执。',
    }))
  })

  it('falls back from formedTurn to source Block, earliest adoption, then current-only', async () => {
    const sourceFallback = structuredClone(snapshot)
    delete sourceFallback.events[0]!.formedTurn
    const sourceResult = await request('/api/stratagate/memories?namespace=source-fallback&kind=events', 'GET', {
      adminSnapshot: async () => sourceFallback,
    } as unknown as StrataGateRuntime)
    expect(sourceResult.body.items[0].weightTrajectory).toMatchObject({
      formedTurn: null,
      trajectoryStartTurn: 4,
      formationTurnSource: 'sourceBlock',
      points: expect.arrayContaining([expect.objectContaining({ turn: 4, kind: 'creation', label: '来源' })]),
    })

    const adoptionFallback = structuredClone(sourceFallback)
    adoptionFallback.blocks = []
    const adoptionResult = await request('/api/stratagate/memories?namespace=adoption-fallback&kind=events', 'GET', {
      adminSnapshot: async () => adoptionFallback,
    } as unknown as StrataGateRuntime)
    expect(adoptionResult.body.items[0].weightTrajectory).toMatchObject({
      formedTurn: null,
      trajectoryStartTurn: 8,
      formationTurnSource: null,
      points: expect.arrayContaining([expect.objectContaining({ turn: 8, kind: 'adoption' })]),
    })

    const currentOnly = structuredClone(adoptionFallback)
    currentOnly.usageReceipts = []
    currentOnly.events[0]!.weight = { ...currentOnly.events[0]!.weight, mentionCount: 1, lastAdoptedTurn: 6 }
    const currentResult = await request('/api/stratagate/memories?namespace=current-fallback&kind=events', 'GET', {
      adminSnapshot: async () => currentOnly,
    } as unknown as StrataGateRuntime)
    expect(currentResult.body.items[0].weightTrajectory).toMatchObject({
      formedTurn: null,
      trajectoryStartTurn: 8,
      formationTurnSource: null,
      points: [expect.objectContaining({ turn: 8, kind: 'current' })],
    })
  })

  it('changes the dashboard ETag when the plugin version changes without a memory revision change', async () => {
    // This is the ETag generated before the plugin version was included.
    const oldEtag = `"${createHash('sha256')
      .update('dsh:project:test:7\0dsh:project:test\0')
      .digest('base64url')
      .slice(0, 24)}"`
    const second = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest', 'GET', runtime, undefined, { 'if-none-match': oldEtag })
    expect(second.status).toBe(200)
    expect(second.headers.ETag).not.toBe(oldEtag)
  })

  it('refreshes duplicate repair progress even when no Event revision changed', async () => {
    let completed = false
    const repairRuntime = { ...runtime, adminDuplicateRepairStatus: () => ({ version: 1,
      status: completed ? 'completed' : 'pending', scannedAt: '2026-10-18T00:00:00Z', scannedEvents: 2,
      candidates: 1, processed: completed ? 1 : 0, merged: 0, retained: completed ? 1 : 0, failed: 0,
    }) } as unknown as StrataGateRuntime
    const first = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest', 'GET', repairRuntime)
    expect(first.body.processing).toBe(true)
    completed = true
    const second = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest', 'GET', repairRuntime, undefined, { 'if-none-match': first.headers.ETag! })
    expect(second.status).toBe(200)
    expect(second.headers.ETag).not.toBe(first.headers.ETag)
    expect(second.body.processing).toBe(false)
    expect(second.body.overview.namespaces[0].duplicateRepair).toMatchObject({ status: 'completed', retained: 1 })
  })

  it('filters short-term Blocks and the open tail by the selected conversation', async () => {
    const first = {
      ...snapshot.blocks[0]!,
      threadId: 'thread-a',
      l5Raw: snapshot.blocks[0]!.l5Raw.map((message) => ({ ...message, threadId: 'thread-a' })),
    }
    const second = {
      ...snapshot.blocks[0]!,
      id: 'blk_2',
      threadId: 'thread-b',
      sequence: 2,
      l0Title: 'Second conversation',
      l5Raw: [{ ...snapshot.blocks[0]!.l5Raw[0]!, id: 'msg_2', threadId: 'thread-b', content: 'Second conversation prompt' }],
    }
    const threadedRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [first, second],
        openTail: [{ id: 'open_1', threadId: 'thread-b', role: 'user' as const, content: 'Continue second conversation', createdAt: '2026-08-19T00:00:00.000Z' }],
      }),
    } as unknown as StrataGateRuntime

    const firstResult = await request('/api/stratagate/memories?namespace=threaded&kind=blocks&threadId=thread-a', 'GET', threadedRuntime)
    expect(firstResult.body).toMatchObject({ activeThreadId: 'thread-a', items: [{ id: 'blk_1' }], openBlock: { turnRange: null } })
    expect(firstResult.body.items).toHaveLength(1)

    const secondResult = await request('/api/stratagate/memories?namespace=threaded&kind=blocks&threadId=thread-b', 'GET', threadedRuntime)
    expect(secondResult.body).toMatchObject({ activeThreadId: 'thread-b', items: [{ id: 'blk_2' }], openBlock: { turnRange: [5, 5] } })
    expect(secondResult.body.conversations.map(({ id }: { id: string }) => id)).toEqual(['thread-b', 'thread-a'])
  })

  it('maps Block and open progress to receipt-backed DSH Turn numbers when turns have gaps', async () => {
    const messages = [
      { id: 'gap-u1', role: 'user' as const, content: 'First remembered turn', threadId: 'thread-gap', createdAt: '2026-08-20T00:00:00.000Z' },
      { id: 'gap-a1', role: 'assistant' as const, content: 'First answer', threadId: 'thread-gap', createdAt: '2026-08-20T00:00:00.000Z' },
      { id: 'gap-u2', role: 'user' as const, content: 'Second remembered turn', threadId: 'thread-gap', createdAt: '2026-08-20T00:02:00.000Z' },
      { id: 'gap-a2', role: 'assistant' as const, content: 'Second answer', threadId: 'thread-gap', createdAt: '2026-08-20T00:02:00.000Z' },
    ]
    const gapRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blockTurnSize: 2,
        blocks: [{ ...snapshot.blocks[0]!, threadId: 'thread-gap', startTurn: 1, endTurn: 2, l5Raw: messages }],
        openTail: [
          { id: 'gap-u3', role: 'user' as const, content: 'Open remembered turn', threadId: 'thread-gap', createdAt: '2026-08-20T00:04:00.000Z' },
          { id: 'gap-a3', role: 'assistant' as const, content: 'Open answer', threadId: 'thread-gap', createdAt: '2026-08-20T00:04:00.000Z' },
        ],
        ingestionReceipts: [
          { id: 'dsh:thread-gap:turn:3', createdAt: '2026-08-20T00:00:00.000Z' },
          { id: 'dsh:thread-gap:turn:5', createdAt: '2026-08-20T00:02:00.000Z' },
          { id: 'dsh:thread-gap:turn:7', createdAt: '2026-08-20T00:04:00.000Z' },
        ],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=gaps&kind=blocks&threadId=thread-gap', 'GET', gapRuntime)
    expect(result.body).toMatchObject({
      items: [{ id: 'blk_1', turnRange: [3, 5] }],
      openBlock: { turnRange: [7, 7], turns: 1, capacity: 2 },
    })
  })

  it('recovers legacy conversation boundaries from ingestion receipts without rewriting mixed Blocks', async () => {
    const mixed = {
      ...snapshot.blocks[0]!,
      l5Raw: [
        { id: 'a-user', role: 'user' as const, content: 'Alpha question', createdAt: '2026-08-18T00:00:00.000Z' },
        { id: 'a-assistant', role: 'assistant' as const, content: 'Alpha answer', createdAt: '2026-08-18T00:00:00.000Z' },
        { id: 'b-user', role: 'user' as const, content: 'Beta question', createdAt: '2026-08-18T01:00:00.000Z' },
        { id: 'b-assistant', role: 'assistant' as const, content: 'Beta answer', createdAt: '2026-08-18T01:00:00.000Z' },
      ],
    }
    const recoveredRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [mixed],
        openTail: [],
        ingestionReceipts: [
          { id: 'dsh:session-alpha:turn:1', createdAt: '2026-08-18T00:00:00.000Z' },
          { id: 'dsh:session-beta:turn:1', createdAt: '2026-08-18T01:00:00.000Z' },
        ],
      }),
    } as unknown as StrataGateRuntime

    const alpha = await request('/api/stratagate/memories?namespace=recovered&kind=blocks&threadId=session-alpha', 'GET', recoveredRuntime)
    expect(alpha.body).toMatchObject({
      activeThreadId: 'session-alpha',
      items: [{ id: expect.stringContaining('virtual:blk_1:'), threadId: 'session-alpha', virtual: true, turnRange: [1, 1] }],
    })
    expect(alpha.body.conversations.map(({ id }: { id: string }) => id)).toEqual(['session-beta', 'session-alpha'])
    expect(alpha.body.conversations.some(({ id }: { id: string }) => id === '__legacy__')).toBe(false)

    const detail = await request(`/api/stratagate/sources?namespace=recovered&blockId=${encodeURIComponent(alpha.body.items[0].id)}`, 'GET', recoveredRuntime)
    expect(detail.body).toMatchObject({ virtual: true, messages: [{ id: 'a-user' }, { id: 'a-assistant' }] })
    expect(detail.body.layers[5].content).toContain('Alpha question')
    expect(detail.body.layers[5].content).not.toContain('Beta question')

    const emptyHostSession = await request('/api/stratagate/memories?namespace=recovered&kind=blocks&threadId=session-without-memory', 'GET', recoveredRuntime)
    expect(emptyHostSession.body).toMatchObject({ activeThreadId: 'session-without-memory', items: [], openBlock: { messages: 0 } })
  })

  it('expands source evidence with server-side secret redaction', async () => {
    const result = await request('/api/stratagate/sources?namespace=dsh%3Aproject%3Atest&eventId=evt_1')
    expect(result.status).toBe(200)
    expect(result.body.messages[0].content).toBe('Use pnpm. api_key=[REDACTED]')
    expect(result.body.messages[0].toolCalls[0].arguments.authorization).toBe('Bearer [REDACTED]')
    expect(result.body.events[0].weightTrajectory).toMatchObject({
      currentWeight: 1,
      effectiveAdoptions: 1,
      floorWeight: 0,
      criticality: 'routine',
      adoptionHistoryComplete: true,
      adoptionHistory: [{ sessionId: 's1', turn: 8, createdAt: '2026-08-18T00:01:00.000Z' }],
    })
  })

  it('returns only participant node ids with aliases for Event participant pills', async () => {
    const participantSnapshot = structuredClone(snapshot)
    participantSnapshot.events[0]!.temporal = {
      participantNodeIds: ['node_1'],
      participants: ['pnpm', 'package-manager', 'Alice'],
    }
    participantSnapshot.graphNodes[0]!.aliases = ['package-manager']
    participantSnapshot.graphNodes.push({
      ...participantSnapshot.graphNodes[0]!,
      id: 'node_related_only',
      name: 'Related only by source Event',
      aliases: [],
    })
    const participantRuntime = { adminSnapshot: async () => participantSnapshot } as unknown as StrataGateRuntime
    const memories = await request('/api/stratagate/memories?namespace=participants&kind=events', 'GET', participantRuntime)
    expect(memories.body.items[0].relatedNodes).toEqual([{
      id: 'node_1', name: 'pnpm', type: 'tool', aliases: ['package-manager'],
    }])
    const source = await request('/api/stratagate/sources?namespace=participants&eventId=evt_1', 'GET', participantRuntime)
    expect(source.body.relatedNodes).toEqual([{
      id: 'node_1', name: 'pnpm', type: 'tool', aliases: ['package-manager'],
    }])
  })

  it('omits participant nodes whose effective name provenance is hidden', async () => {
    const hiddenNameSnapshot = structuredClone(snapshot)
    hiddenNameSnapshot.events[0]!.temporal = {
      participantNodeIds: ['node_1', 'node_hidden_name'],
    }
    hiddenNameSnapshot.graphNodes.push({
      ...hiddenNameSnapshot.graphNodes[0]!,
      id: 'node_hidden_name',
      name: 'npm',
      type: 'tool',
      aliases: [],
      sourceEventIds: ['evt_1'],
      metadataProvenance: { name: ['evt_deleted_or_forgotten'] },
    })
    const hiddenRuntime = { adminSnapshot: async () => hiddenNameSnapshot } as unknown as StrataGateRuntime
    const source = await request('/api/stratagate/sources?namespace=hidden-name&eventId=evt_1', 'GET', hiddenRuntime)
    expect(source.body.relatedNodes).toEqual([{
      id: 'node_1', name: 'pnpm', type: 'tool', aliases: [],
    }])
  })

  it('returns adoptionReceipts, relatedEvents, and enriched block provenance for event sources', async () => {
    const richSnapshot = structuredClone(snapshot)
    richSnapshot.events.push({
      ...richSnapshot.events[0]!,
      id: 'evt_2',
      title: 'Related benchmark decision',
    })
    richSnapshot.events[0]!.temporal = {
      ...richSnapshot.events[0]!.temporal,
      relatedEventIds: ['evt_2'],
    }
    richSnapshot.usageReceipts.push({
      id: 'rec_detail_1',
      eventIds: ['evt_1'],
      elementIds: [],
      createdAt: '2026-09-04T10:00:00.000Z',
      audit: {
        sessionId: 'sess_1',
        turn: 2,
        fit: 'Matched pnpm preference during workspace check.',
      },
    })
    const richRuntime = { adminSnapshot: async () => richSnapshot } as unknown as StrataGateRuntime
    const source = await request('/api/stratagate/sources?namespace=rich-detail&eventId=evt_1', 'GET', richRuntime)
    expect(source.status).toBe(200)
    expect(source.body.relatedEvents).toEqual([
      expect.objectContaining({ id: 'evt_2', title: 'Related benchmark decision', relation: '相关' }),
    ])
    expect(source.body.adoptionReceipts).toEqual([
      expect.objectContaining({ receiptId: 'rec_detail_1', fit: 'Matched pnpm preference during workspace check.' }),
      expect.objectContaining({ receiptId: 'dsh:s1:tool:c1', fit: 'Direct project decision.' }),
    ])
    expect(source.body.blocks[0]).toMatchObject({
      id: 'blk_1',
      summary: richSnapshot.blocks[0]!.l1Summary,
      startTurn: richSnapshot.blocks[0]!.startTurn,
      endTurn: richSnapshot.blocks[0]!.endTurn,
    })
  })

  it('reports the injected surface layer separately from the decay target', async () => {
    const layerRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [{
          ...snapshot.blocks[0]!,
          threadId: 'thread-layer',
          surfaceCurrentLevel: 5 as const,
          pointerAnchorLevel: 4 as const,
          l5Raw: snapshot.blocks[0]!.l5Raw.map((message) => ({ ...message, threadId: 'thread-layer' })),
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=layers&kind=blocks&threadId=thread-layer', 'GET', layerRuntime)
    const block = result.body.items[0]
    expect(block).toMatchObject({ currentLevel: 5, targetLevel: 4 })
    expect(block.currentTokens).toBe(block.layerTokens.find(({ level }: { level: number }) => level === 5).tokens)
    expect(block.compressionPercent).toBe(Math.round(block.currentTokens / block.l5Tokens * 100))
  })

  it('rebuilds deterministic preview layers for Blocks stored by older versions', async () => {
    const legacyRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [{
          ...snapshot.blocks[0]!,
          threadId: 'thread-legacy-layers',
          l3Condensed: 'stale oversized L3 '.repeat(1_000),
          l4Readable: 'stale oversized L4 '.repeat(1_000),
          l5Raw: snapshot.blocks[0]!.l5Raw.map((message) => ({ ...message, threadId: 'thread-legacy-layers' })),
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=legacy-layers&kind=blocks&threadId=thread-legacy-layers', 'GET', legacyRuntime)
    const layers = result.body.items[0].layerTokens
    const tokens = Object.fromEntries(layers.map(({ level, tokens }: { level: number; tokens: number }) => [level, tokens]))
    expect(tokens[3]).toBeLessThanOrEqual(tokens[4])
    expect(tokens[4]).toBeLessThanOrEqual(tokens[5])
    expect(tokens[3]).toBeLessThan(1_000)
  })

  it('exposes sealed-but-pending Block compression state separately from long-term processing', async () => {
    const pendingRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        blocks: [{
          ...snapshot.blocks[0]!,
          threadId: 'thread-pending',
          processingStatus: 'pending' as const,
          l0Title: undefined,
          l0Tags: undefined,
          l1Summary: undefined,
          l2Keypoints: undefined,
          l5Raw: snapshot.blocks[0]!.l5Raw.map((message) => ({ ...message, threadId: 'thread-pending' })),
        }],
        summaryJobs: [{
          blockId: 'blk_1', status: 'running' as const, attempts: 1, lastError: null, nextRetryAt: null,
          updatedAt: '2026-08-18T00:00:01.000Z',
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=pending&kind=blocks&threadId=thread-pending', 'GET', pendingRuntime)
    expect(result.body.items[0]).toMatchObject({
      processingStatus: 'pending',
      summaryJob: { status: 'running' },
      layerTokens: [{ level: 3 }, { level: 4 }, { level: 5, percentOfL5: 100 }],
    })
  })

  it('returns the adopted graph node with its directly related graph neighborhood', async () => {
    const relatedRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        graphNodes: [
          ...snapshot.graphNodes,
          {
            ...snapshot.graphNodes[0]!,
            id: 'node_2',
            name: 'StrataGate',
            type: 'project' as const,
          },
        ],
        graphEdges: [{
          id: 'edge_1',
          fromNodeId: 'node_2',
          toNodeId: 'node_1',
          relation: '使用',
          status: 'active' as const,
          confidence: 0.93,
          sourceEventIds: ['evt_1'],
          createdAt: '2026-08-18T00:00:00.000Z',
          updatedAt: '2026-08-18T00:00:00.000Z',
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/sources?namespace=graph&nodeId=node_1', 'GET', relatedRuntime)
    expect(result.body).toMatchObject({
      node: { id: 'node_1' },
      nodes: [{ id: 'node_1' }, { id: 'node_2' }],
      edges: [{ id: 'edge_1', fromNodeId: 'node_2', toNodeId: 'node_1', relation: '使用' }],
    })
  })

  it('filters forgotten Graph metadata and Events from citation source details', async () => {
    const forgottenEvent = {
      ...snapshot.events[0]!, id: 'evt_forgotten_graph_detail', title: 'Forgotten source', summary: 'Forgotten alias secret',
      status: 'forgotten' as const,
    }
    const safeRuntime = {
      adminSnapshot: async () => ({
        ...snapshot,
        events: [...snapshot.events, forgottenEvent],
        graphNodes: [{
          ...snapshot.graphNodes[0]!, name: 'pnpm', aliases: ['forgotten-secret-alias'],
          metadataProvenance: {
            name: ['evt_1'],
            aliases: [{ value: 'forgotten-secret-alias', sourceEventIds: [forgottenEvent.id] }],
          },
          sourceEventIds: ['evt_1', forgottenEvent.id],
        }],
      }),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/sources?namespace=graph-safe&nodeId=node_1', 'GET', safeRuntime)
    expect(result.body.node).toMatchObject({ name: 'pnpm', aliases: [] })
    expect(result.body.events.map(({ id }: { id: string }) => id)).toEqual(['evt_1'])
    expect(JSON.stringify(result.body)).not.toContain('forgotten-secret-alias')
    expect(JSON.stringify(result.body)).not.toContain('Forgotten alias secret')
  })

  it('expands a block into its organized events and elements', async () => {
    const result = await request('/api/stratagate/sources?namespace=dsh%3Aproject%3Atest&blockId=blk_1')
    expect(result.body).toMatchObject({
      events: [{ id: 'evt_1' }],
      elements: [{ id: 'el_1' }],
      messages: [{ id: 'msg_1' }],
      layers: [
        { level: 0, content: expect.stringContaining('Package manager'), tokens: expect.any(Number), percentOfL5: expect.any(Number) },
        { level: 1, content: 'Use pnpm for this project.', tokens: expect.any(Number), percentOfL5: expect.any(Number) },
        { level: 2, content: '- pnpm', tokens: expect.any(Number), percentOfL5: expect.any(Number) },
        { level: 3, content: 'User: Use pnpm. api_key=[REDACTED]\n\nTool call: fetch' },
        { level: 4, content: 'User: Use pnpm. api_key=[REDACTED]\n\nTool call: fetch' },
        { level: 5, content: 'user: Use pnpm. api_key=[REDACTED]\n\nTool call (raw): {"name":"fetch","arguments":{"authorization":"Bearer [REDACTED]"}}' },
      ],
    })
  })

  it('actively lifts a Block to one requested layer', async () => {
    expandedBlock = null
    const result = await request('/api/stratagate/blocks/expand?namespace=dsh%3Aproject%3Atest&blockId=blk_1&level=L4', 'PATCH')
    expect(result).toMatchObject({ status: 200, body: { id: 'blk_1', level: 4 } })
    expect(expandedBlock).toEqual({ namespace: 'dsh:project:test', id: 'blk_1', target: 'L4' })

    const invalid = await request('/api/stratagate/blocks/expand?namespace=dsh%3Aproject%3Atest&blockId=blk_1&level=L9', 'PATCH')
    expect(invalid).toMatchObject({ status: 400, body: { error: expect.stringContaining('L0 through L5') } })
  })

  it('distinguishes a preflight rejection from an ambiguous save failure', async () => {
    const url = '/api/stratagate/blocks/expand?namespace=test&blockId=blk_1&level=L4'
    const rejected = { ...runtime, adminExpandBlock: async () => { throw Object.assign(new Error('当前模型预计放不下'), { code: 'BLOCK_SELECTION_REJECTED' }) } } as unknown as StrataGateRuntime
    expect(await request(url, 'PATCH', rejected)).toMatchObject({ status: 409, body: { code: 'BLOCK_SELECTION_REJECTED', error: '当前模型预计放不下' } })
    const ambiguous = { ...runtime, adminExpandBlock: async () => { throw new Error('native save failed') } } as unknown as StrataGateRuntime
    expect(await request(url, 'PATCH', ambiguous)).toMatchObject({ status: 500, body: { error: 'native save failed' } })
  })

  it.each(['pending', 'blocked'] as const)('reports a %s selection separately from the actual injected level', async (status) => {
    const state = structuredClone(snapshot)
    Object.assign(state.blocks[0]!, { threadId: 's1', pointerCurrentLevel: 4, pointerAnchorLevel: 4,
      surfaceCurrentLevel: 0, lastLiftedBy: 'user', lastLiftedAt: '2026-10-27T12:00:00Z' })
    state.blocks[0]!.l5Raw[0]!.threadId = 's1'
    const target = { ...runtime, adminSnapshot: async () => state,
      adminBlockSurfaceSync: () => ({ status, message: '当前模型上下文尚未更新' }) } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks&threadId=s1', 'GET', target)
    expect(result.body.items[0]).toMatchObject({ currentLevel: 0, targetLevel: 4, surfaceSync: { status, message: '当前模型上下文尚未更新' } })

    const dash = await request('/api/stratagate/dashboard?namespace=dsh%3Aproject%3Atest&threadId=s1', 'GET', {
      ...target,
      adminSnapshotEntries: async () => [{ namespace: 'dsh:project:test', revision: 1, snapshot: state }],
      adminSurfaceSyncFingerprint: () => JSON.stringify([['blk_1', { status, message: '当前模型上下文尚未更新' }]]),
    } as unknown as StrataGateRuntime)
    expect(dash.body.data.blocks[0]).toMatchObject({ currentLevel: 0, targetLevel: 4, surfaceSync: { status, message: '当前模型上下文尚未更新' } })
  })

  it('exposes all six layer token counts once summaries exist even if long-term extraction failed', async () => {
    const state = structuredClone(snapshot)
    state.blocks[0]!.processingStatus = 'pending'
    state.blocks[0]!.threadId = 's1'
    state.blocks[0]!.l5Raw[0]!.threadId = 's1'
    state.summaryJobs = [{ blockId: 'blk_1', status: 'succeeded', attempts: 1, lastError: null, nextRetryAt: null, updatedAt: '2026-08-18T00:03:00.000Z' }]
    state.extractionJobs = [{ blockId: 'blk_1', status: 'failed', attempts: 3, lastError: 'failed', nextRetryAt: null, updatedAt: '2026-08-18T00:04:00.000Z' }]
    const target = { ...runtime, adminSnapshot: async () => state } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks&threadId=s1', 'GET', target)
    expect(result.body.items[0].layerTokens.map((item: { level: number }) => item.level)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('keeps an unknown surface level pending after restart instead of claiming the selection is applied', async () => {
    const state = structuredClone(snapshot)
    Object.assign(state.blocks[0]!, { threadId: 's1', pointerAnchorLevel: 4,
      lastLiftedBy: 'user', lastLiftedAt: '2026-10-27T12:00:00Z' })
    state.blocks[0]!.l5Raw[0]!.threadId = 's1'
    const target = { ...runtime, adminSnapshot: async () => state } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks&threadId=s1', 'GET', target)
    expect(result.body.items[0]).toMatchObject({ surfaceLevelKnown: false, surfaceSync: { status: 'pending' } })
  })

  it('marks blocks compacted by DSH as hostCompacted instead of reporting stale surfaceCurrentLevel', async () => {
    const state = structuredClone(snapshot)
    Object.assign(state.blocks[0]!, { threadId: 's1', surfaceCurrentLevel: 5, pointerCurrentLevel: 5 })
    state.blocks[0]!.l5Raw[0]!.threadId = 's1'
    const target = {
      ...runtime,
      adminSnapshot: async () => state,
      adminThreadBlockSurfaceStates: () => new Map([['blk_1', { hostCompacted: true }]]),
    } as unknown as StrataGateRuntime
    const result = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks&threadId=s1', 'GET', target)
    expect(result.body.items[0]).toMatchObject({
      hostCompacted: true,
      surfaceLevelKnown: false,
      surfaceSync: { status: 'blocked', reason: 'host-compacted', message: expect.stringContaining('DeepSeek Harness 自动压缩') },
    })
  })

  it('links answer audit records to events and original messages', async () => {
    const result = await request('/api/stratagate/audit?namespace=dsh%3Aproject%3Atest')
    expect(result.body.items[0]).toMatchObject({
      audit: { sessionId: 's1', turn: 8, batchId: 'batch_4', evidenceRefs: ['event:evt_1'] },
      events: [{ id: 'evt_1' }],
      sourceMessages: [{ id: 'msg_1' }],
    })
  })

  it('keeps per-request caps while allowing later memory and audit pages', async () => {
    const events = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=events&offset=1&limit=200')
    const blocks = await request('/api/stratagate/memories?namespace=dsh%3Aproject%3Atest&kind=blocks&offset=1&limit=200')
    const audits = await request('/api/stratagate/audit?namespace=dsh%3Aproject%3Atest&offset=1&limit=100')
    expect(events.body).toMatchObject({ total: 1, offset: 1, limit: 200, items: [] })
    expect(blocks.body).toMatchObject({ total: 1, offset: 1, limit: 200, items: [] })
    expect(audits.body).toMatchObject({ total: 1, offset: 1, limit: 100, items: [] })
  })

  it('updates the global Block settings while memory routes remain read-only', async () => {
    updatedLambda = null
    updatedEventLambda = null
    updatedTurnSize = null
    updatedAgentWeight = null
    const settings = await request('/api/stratagate/settings?blockTurnSize=3&blockDecayLambda=0.15&eventDecayLambda=0.02&agentMemoryRetrievalWeight=2.5', 'PATCH')
    expect(settings).toMatchObject({ status: 200, body: { blockTurnSize: 3, blockDecayLambda: 0.15, eventDecayLambda: 0.02, agentMemoryRetrievalWeight: 2.5 } })
    expect(updatedTurnSize).toBe(3)
    expect(updatedLambda).toBe(0.15)
    expect(updatedEventLambda).toBe(0.02)
    expect(updatedAgentWeight).toBe(2.5)

    const invalid = await request('/api/stratagate/settings?blockDecayLambda=nope', 'PATCH')
    expect(invalid).toMatchObject({ status: 400, body: { error: expect.stringContaining('blockDecayLambda') } })
    const invalidEventLambda = await request('/api/stratagate/settings?eventDecayLambda=-0.01', 'PATCH')
    expect(invalidEventLambda).toMatchObject({ status: 400, body: { error: expect.stringContaining('eventDecayLambda') } })
    const invalidTurnSize = await request('/api/stratagate/settings?blockTurnSize=2.5', 'PATCH')
    expect(invalidTurnSize).toMatchObject({ status: 400, body: { error: expect.stringContaining('blockTurnSize') } })
    const invalidWeight = await request('/api/stratagate/settings?agentMemoryRetrievalWeight=9', 'PATCH')
    expect(invalidWeight).toMatchObject({ status: 400, body: { error: expect.stringContaining('agentMemoryRetrievalWeight') } })

    const result = await request('/api/stratagate/memories', 'POST')
    expect(result).toMatchObject({ status: 405, body: { error: expect.stringContaining('read-only') } })
  })

  it('updates the Profile character limit through the settings PATCH route', async () => {
    let stored = 6000
    const limitRuntime = {
      getProfileTotalMaxLength: () => stored,
      getPersistentProfile: () => ({ preferredLanguage: '中文' }),
      adminSetProfileTotalMaxLength: (value: number) => {
        if (!Number.isSafeInteger(value) || value < 2000 || value > 12000) throw new RangeError('profile character limit must be an integer between 2000 and 12000')
        stored = value
        return value
      },
    } as unknown as StrataGateRuntime
    expect(await request('/api/stratagate/settings', 'PATCH', limitRuntime, { profileMaxLength: 8000 }))
      .toMatchObject({ status: 200, body: { profileMaxLength: 8000 } })
    expect(stored).toBe(8000)
    expect(await request('/api/stratagate/settings', 'PATCH', limitRuntime, { profileMaxLength: 900 }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining('between 2000 and 12000') } })
    expect(await request('/api/stratagate/settings', 'PATCH', limitRuntime, { profileMaxLength: '8000' }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining('integer') } })
    const snapshot = await request('/api/stratagate/profile', 'GET', {
      getProfileSnapshot: () => ({ profile: { preferredLanguage: '中文' }, revisions: { preferredLanguage: 2 } }),
      getProfileTotalMaxLength: () => 8000,
    } as unknown as StrataGateRuntime)
    expect(snapshot).toMatchObject({ status: 200, body: { preferredLanguage: '中文', _limits: { totalMaxLength: 8000 } } })
  })

  it('reads and updates one shared Profile field from Settings', async () => {
    const profile = { preferredLanguage: '' }
    let revision = 0
    const calls: unknown[] = []
    const profileRuntime = {
      getProfileSnapshot: () => ({ profile, revisions: { preferredLanguage: revision } }),
      updatePersistentProfile: (field: string, value: string, source: string, _sourceMessageId: unknown, expectedValue: string, expectedRevision: number) => {
        calls.push({ field, value, source, expectedValue, expectedRevision })
        if (profile.preferredLanguage !== expectedValue || revision !== expectedRevision) return { field, value: profile.preferredLanguage, modified: false, conflict: true }
        profile.preferredLanguage = value
        revision++
        return { field, value, modified: true }
      },
    } as unknown as StrataGateRuntime
    expect(await request('/api/stratagate/profile', 'GET', profileRuntime)).toMatchObject({ status: 200, body: { preferredLanguage: '', _revisions: { preferredLanguage: 0 } } })
    expect(await request('/api/stratagate/profile', 'PATCH', profileRuntime, { field: 'preferredLanguage', value: '中文', expectedValue: '', expectedRevision: 0 }))
      .toMatchObject({ status: 200, body: { field: 'preferredLanguage', value: '中文', modified: true } })
    expect(calls).toEqual([{ field: 'preferredLanguage', value: '中文', source: 'settings', expectedValue: '', expectedRevision: 0 }])
    expect(await request('/api/stratagate/profile', 'GET', profileRuntime)).toMatchObject({ body: { preferredLanguage: '中文' } })
    const literal = 'Use password: abc as an example; token=demo stays literal.'
    expect(await request('/api/stratagate/profile', 'PATCH', profileRuntime, { field: 'preferredLanguage', value: literal, expectedValue: '中文', expectedRevision: 1 }))
      .toMatchObject({ body: { value: literal } })
    expect(await request('/api/stratagate/profile', 'GET', profileRuntime)).toMatchObject({ body: { preferredLanguage: literal } })
    expect(await request('/api/stratagate/profile', 'PATCH', profileRuntime, { field: 'preferredLanguage', value: `${literal} More.`, expectedValue: literal, expectedRevision: 2 }))
      .toMatchObject({ body: { value: `${literal} More.` } })
    expect(await request('/api/stratagate/profile', 'PATCH', profileRuntime, { field: 'preferredLanguage', value: 'stale draft', expectedValue: literal, expectedRevision: 2 }))
      .toMatchObject({ status: 409, body: { error: '该项刚刚在其他位置更新' } })
    expect(profile.preferredLanguage).toBe(`${literal} More.`)
    expect((await request('/api/stratagate/profile', 'PATCH', profileRuntime, { field: 'preferredLanguage', value: '中文', other: true })).status).toBe(400)
  })
})


describe('read-only daily-note admin routes', () => {
  async function fixture(run: (runtime: StrataGateRuntime, opened: ReturnType<typeof vi.fn>) => Promise<void>, enabled = true, dailyNotesInjectionDays = 3) {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-daily-api-'))
    const opened = vi.fn(async () => {})
    const runtime = new StrataGateRuntime(resolveConfig({ database: join(root, 'memory.db'), dailyNotesEnabled: enabled, dailyNotesInjectionDays, dailyNotesTimeZone: 'Asia/Shanghai' }),
      { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge,
      () => {}, async () => {}, () => undefined, opened)
    try { await run(runtime, opened) } finally { await runtime.close(); await rm(root, { recursive: true, force: true }) }
  }
  it.each([1, 7, 30])('reports the configured %s days using the same selection as injection', async days => {
    await fixture(async runtime => {
      for (let d = 1; d <= 10; d++) await runtime.dailyNotes.write('n', { date: `2026-10-${String(d).padStart(2, '0')}`, title: 'A', content: 'progress' })
      const result = await request('/api/stratagate/daily?namespace=n', 'GET', runtime)
      expect(result.body.injectionDays).toBe(days)
      expect(result.body.injectedDates).toEqual(selectDailyInjectionDates(result.body.dates, days))
      const snapshot = await runtime.dailyNotes.snapshot('n')
      expect((snapshot.match(/^# 2026-/gm) || []).length).toBe(Math.min(days, 10))
    }, true, days)
  })
  it.each([true, false])('lists all dates, shares injection selection and reads existing files when enabled=%s', async enabled => {
    await fixture(async runtime => {
      for (const date of ['2020-01-01', '2020-02-01', '2026-10-27', '2026-10-28']) await runtime.dailyNotes.write('n', { date, title: 'A', content: '当前：验证 `src/client.js`' })
      const result = await request('/api/stratagate/daily?namespace=n', 'GET', runtime)
      expect(result.status).toBe(200)
      expect(result.body).toMatchObject({ enabled, timeZone: 'Asia/Shanghai', dates: ['2026-10-28', '2026-10-27', '2020-02-01', '2020-01-01'] })
      expect(result.body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(result.body.injectedDates).toEqual(selectDailyInjectionDates(result.body.dates))
      const snapshot = await runtime.dailyNotes.snapshot('n')
      for (const date of result.body.injectedDates) expect(snapshot).toContain('# ' + date)
      expect(snapshot).not.toContain('2020-01-01')
      expect(await request('/api/stratagate/daily/note?namespace=n&date=2026-10-28', 'GET', runtime)).toMatchObject({ status: 200, body: { date: '2026-10-28', markdown: '# 2026-10-28\n\n## A\n当前：验证 `src/client.js`\n' } })
      expect((await request('/api/stratagate/daily?namespace=other', 'GET', runtime)).body).toMatchObject({ scope: 'global', dates: result.body.dates })
      expect((await request('/api/stratagate/daily', 'GET', runtime)).body.dates).toEqual(result.body.dates)
    }, enabled)
  })
  it('writes and edits one global note regardless of namespace', async () => {
    await fixture(async runtime => {
      const created = await request('/api/stratagate/daily', 'POST', runtime, { date: '2026-10-28', title: 'work', content: 'Project A progress' })
      expect(created).toMatchObject({ status: 200, body: { scope: 'global', date: '2026-10-28', operation: '新增' } })
      const updated = await request('/api/stratagate/daily/note?namespace=other', 'PATCH', runtime, { date: '2026-10-28', title: 'work', old_text: 'Project A progress', content: 'Project A done' })
      expect(updated).toMatchObject({ status: 200, body: { scope: 'global', operation: '修改' } })
      expect(await request('/api/stratagate/daily/note?date=2026-10-28', 'GET', runtime)).toMatchObject({ status: 200, body: { scope: 'global', markdown: '# 2026-10-28\n\n## work\nProject A done\n' } })
    })
  })
  it('applies live daily-note edits without remounting and invalidates cached snapshots', async () => {
    await fixture(async runtime => {
      for (const date of ['2026-10-28', '2026-10-27', '2026-10-26', '2026-10-25']) {
        await runtime.dailyNotes.write('n', { date, title: 'A', content: 'progress' })
      }
      expect((await runtime.dailyNotes.snapshot('n')).match(/^# 2026-/gm)).toHaveLength(3)
      runtime.applyLiveDailyNotes(true, 'Asia/Tokyo', 2)
      const result = await request('/api/stratagate/daily?namespace=n', 'GET', runtime)
      expect(result.body).toMatchObject({ enabled: true, timeZone: 'Asia/Tokyo', injectionDays: 2 })
      expect(result.body.injectedDates).toHaveLength(2)
      // The cached session snapshot must reflect the new lookback immediately.
      expect((await runtime.dailyNotes.snapshot('n')).match(/^# 2026-/gm)).toHaveLength(2)
      runtime.applyLiveDailyNotes(false, undefined, undefined)
      expect((await request('/api/stratagate/daily?namespace=n', 'GET', runtime)).body.enabled).toBe(false)
      expect(runtime.dailyNotes.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
      expect(() => runtime.applyLiveDailyNotes(true, undefined, 31)).toThrow('dailyNotesInjectionDays')
      expect(runtime.dailyNotes.injectionDays).toBe(2)
    })
  })
  it('distinguishes invalid date, missing file and failed reads; rejects writes and missing namespace', async () => {
    await fixture(async runtime => {
      for (const date of ['', '2026-02-30', '../secret', '2026-1-1']) expect((await request('/api/stratagate/daily/note?namespace=n&date=' + encodeURIComponent(date), 'GET', runtime)).status).toBe(400)
      expect((await request('/api/stratagate/daily/note?namespace=n&date=2026-10-28', 'GET', runtime)).status).toBe(404)
      expect((await request('/api/stratagate/daily', 'GET', runtime)).status).toBe(200)
      expect((await request('/api/stratagate/daily', 'DELETE', runtime)).status).toBe(405)
      await mkdir(join(runtime.dailyNotes.directory('n'), '2026-10-28.md'), { recursive: true })
      const failed = await request('/api/stratagate/daily/note?namespace=n&date=2026-10-28', 'GET', runtime)
      expect(failed.status).toBe(500); expect(failed.body.error).toBeTruthy(); expect(failed.body).not.toHaveProperty('markdown')
      await rm(runtime.dailyNotes.directory('n'), { recursive: true }); await writeFile(runtime.dailyNotes.directory('n'), 'not a directory')
      expect((await request('/api/stratagate/daily?namespace=n', 'GET', runtime)).status).toBe(500)
    })
  })
  it('creates and opens only the namespace daily directory, even when disabled', async () => {
    await fixture(async (runtime, opened) => {
      expect((await request('/api/stratagate/daily/open-directory?namespace=n', 'GET', runtime)).status).toBe(405)
      expect((await request('/api/stratagate/daily/open-directory?namespace=n', 'POST', runtime)).status).toBe(200)
      expect(opened).toHaveBeenCalledWith(runtime.dailyNotes.directory('n'), expect.any(AbortSignal))
      opened.mockRejectedValueOnce(new Error('directory access denied'))
      expect(await request('/api/stratagate/daily/open-directory?namespace=n', 'POST', runtime)).toMatchObject({ status: 500, body: { error: 'directory access denied' } })
    }, false)
  })
  it('returns explicit errors for in-memory daily storage', async () => {
    const runtime = new StrataGateRuntime(resolveConfig({ database: ':memory:' }), { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge)
    try {
      for (const [path, method] of [['daily', 'GET'], ['daily/note?date=2026-10-28', 'GET'], ['daily/open-directory', 'POST']]) {
        const result = await request('/api/stratagate/' + path + (path!.includes('?') ? '&' : '?') + 'namespace=n', method, runtime)
        expect(result.status).toBe(500); expect(result.body.error).toContain(':memory:')
      }
    } finally { await runtime.close() }
  })

  it('persists agentMemoryEnabled through PATCH /api/stratagate/settings and restores across restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-agent-memory-setting-'))
    const database = join(directory, 'memory.db')
    const models = { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge
    const runtime = new StrataGateRuntime(resolveConfig({ database }), models)
    try {
      await runtime.syncConfiguredSettings()
      expect(runtime.agentMemoryEnabled).toBe(true)
      const before = await request('/api/stratagate/overview', 'GET', runtime)
      expect(before.status).toBe(200)
      expect(before.body.agentMemoryEnabled).toBe(true)

      const disabled = await request('/api/stratagate/settings?agentMemoryEnabled=false', 'PATCH', runtime)
      expect(disabled).toMatchObject({ status: 200, body: { agentMemoryEnabled: false } })
      expect(runtime.agentMemoryEnabled).toBe(false)
      expect((await request('/api/stratagate/overview', 'GET', runtime)).body.agentMemoryEnabled).toBe(false)

      const invalid = await request('/api/stratagate/settings?agentMemoryEnabled=maybe', 'PATCH', runtime)
      expect(invalid.status).toBe(400)
    } finally {
      await runtime.close()
    }

    const restarted = new StrataGateRuntime(resolveConfig({ database }), models)
    try {
      await restarted.syncConfiguredSettings()
      expect(restarted.agentMemoryEnabled).toBe(false)
      const reenabled = await request('/api/stratagate/settings', 'PATCH', restarted, { agentMemoryEnabled: true })
      expect(reenabled).toMatchObject({ status: 200, body: { agentMemoryEnabled: true } })
      expect(restarted.agentMemoryEnabled).toBe(true)
    } finally {
      await restarted.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('isolates daily-note admin routes by namespace and reflects live scope changes in overview and dashboard ETag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-daily-ns-api-'))
    const opened = vi.fn(async () => {})
    const runtime = new StrataGateRuntime(
      resolveConfig({
        database: join(root, 'memory.db'),
        dailyNotesScope: 'namespace',
        defaultSearchScope: 'current',
        dailyNotesTimeZone: 'Asia/Shanghai',
      }),
      { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge,
      () => {},
      async () => {},
      () => undefined,
      opened,
    )
    try {
      expect((await request('/api/stratagate/daily', 'GET', runtime)).status).toBe(400)
      expect((await request('/api/stratagate/daily/note?date=2026-10-28', 'GET', runtime)).status).toBe(400)
      expect((await request('/api/stratagate/daily/open-directory', 'POST', runtime)).status).toBe(400)

      const writeA = await request('/api/stratagate/daily?namespace=ns-a', 'POST', runtime, { date: '2026-10-28', title: 'Task', content: 'A only' })
      expect(writeA).toMatchObject({ status: 200, body: { scope: 'namespace', date: '2026-10-28' } })
      const writeB = await request('/api/stratagate/daily?namespace=ns-b', 'POST', runtime, { date: '2026-10-28', title: 'Task', content: 'B only' })
      expect(writeB).toMatchObject({ status: 200, body: { scope: 'namespace', date: '2026-10-28' } })

      const noteA = await request('/api/stratagate/daily/note?namespace=ns-a&date=2026-10-28', 'GET', runtime)
      const noteB = await request('/api/stratagate/daily/note?namespace=ns-b&date=2026-10-28', 'GET', runtime)
      expect(noteA.body).toMatchObject({ scope: 'namespace', markdown: expect.stringContaining('A only') })
      expect(noteA.body.markdown).not.toContain('B only')
      expect(noteB.body).toMatchObject({ scope: 'namespace', markdown: expect.stringContaining('B only') })
      expect(noteB.body.markdown).not.toContain('A only')

      expect((await request('/api/stratagate/daily?namespace=ns-empty', 'GET', runtime)).body).toMatchObject({ scope: 'namespace', dates: [] })

      const openA = await request('/api/stratagate/daily/open-directory?namespace=ns-a', 'POST', runtime)
      expect(openA).toMatchObject({ status: 200, body: { opened: true, scope: 'namespace', path: runtime.dailyNotes.directory('ns-a') } })

      const overviewBefore = await request('/api/stratagate/overview', 'GET', runtime)
      expect(overviewBefore.body).toMatchObject({ dailyNotesScope: 'namespace', defaultSearchScope: 'current' })
      const dashBefore = await request('/api/stratagate/dashboard', 'GET', runtime)

      runtime.applyLiveDailyNotes(true, 'Asia/Shanghai', 3, 'global')
      runtime.applyLiveDefaultSearchScope('all')
      const overviewAfter = await request('/api/stratagate/overview', 'GET', runtime)
      expect(overviewAfter.body).toMatchObject({ dailyNotesScope: 'global', defaultSearchScope: 'all' })
      const dashAfter = await request('/api/stratagate/dashboard', 'GET', runtime)
      expect(dashAfter.headers.ETag).not.toBe(dashBefore.headers.ETag)
    } finally {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces method checks before namespace checks and keeps write scope consistent during live scope switches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-daily-race-api-'))
    const runtime = new StrataGateRuntime(
      resolveConfig({
        database: join(root, 'memory.db'),
        dailyNotesScope: 'namespace',
        dailyNotesTimeZone: 'Asia/Shanghai',
      }),
      { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge,
    )
    try {
      expect((await request('/api/stratagate/daily/open-directory', 'GET', runtime)).status).toBe(405)
      expect((await request('/api/stratagate/daily', 'DELETE', runtime)).status).toBe(405)

      let status = 0
      let raw = ''
      const response: WebResponse = {
        get statusCode() { return status },
        set statusCode(value) { status = value },
        setHeader() {},
        end(text) { raw = text },
      }
      const streamReq = {
        method: 'POST',
        url: '/api/stratagate/daily?namespace=ns-race',
        async *[Symbol.asyncIterator]() {
          yield JSON.stringify({ date: '2026-10-28', title: 'Race', content: 'captured scope' })
          runtime.applyLiveDailyNotes(true, 'Asia/Shanghai', 3, 'global')
        },
      }
      await handleAdminRequest(runtime, streamReq, response)
      expect(status).toBe(200)
      expect(JSON.parse(raw)).toMatchObject({ scope: 'namespace', date: '2026-10-28' })

      // Verify the note was written into the namespace-isolated store, not global.
      expect((await request('/api/stratagate/daily', 'GET', runtime)).body).toMatchObject({ scope: 'global', dates: [] })
      runtime.applyLiveDailyNotes(true, 'Asia/Shanghai', 3, 'namespace')
      expect((await request('/api/stratagate/daily/note?namespace=ns-race&date=2026-10-28', 'GET', runtime)).body)
        .toMatchObject({ scope: 'namespace', markdown: expect.stringContaining('captured scope') })
    } finally {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects prototype route names and enforces unified JSON body parsing limits and non-object checks', async () => {
    const stubRuntime = {
      adminSnapshot: async () => snapshot,
    } as unknown as StrataGateRuntime
    expect((await request('/api/stratagate/toString', 'GET', stubRuntime)).status).toBe(404)
    expect((await request('/api/stratagate/constructor', 'POST', stubRuntime)).status).toBe(405)
    expect(await request('/api/stratagate/feedback', 'PUT', stubRuntime, 'null')).toMatchObject({
      status: 400,
      body: { error: 'feedback request requires a JSON body' },
    })
    expect(await request('/api/stratagate/import', 'POST', stubRuntime, '[]')).toMatchObject({
      status: 400,
      body: { error: '导入请求缺少 JSON body' },
    })
    let status = 0
    let raw = ''
    await handleAdminRequest(stubRuntime, {
      method: 'POST',
      url: '/api/stratagate/jobs/dismiss',
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(65537, 0x61)
      },
    }, {
      get statusCode() { return status },
      set statusCode(value) { status = value },
      setHeader() {},
      end(text) { raw = text },
    })
    expect(status).toBe(413)
    expect(JSON.parse(raw)).toEqual({ error: 'Job dismissal exceeds 64 KB' })
  })
})
