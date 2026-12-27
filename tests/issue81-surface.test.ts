import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionSeq } from '@deepseek-ai/dsh-session'
import { createSessionFormatCatalogWithChildren, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { releasedV3SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { StrataGate, estimateTokens, renderBlock, type BlockContextEntry, type MemoryBlock } from '@diqier/stratagate'
import { SqliteStorage } from '@diqier/stratagate/sqlite'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SystemPrompt, { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as pluginEntry from '../src/index.js'
import type { DshModelBridge } from '../src/llm.js'
import { buildDshMessageSource } from '../src/dsh-compatibility.js'
import { blockSurfaceMessage, StrataGateRuntime } from '../src/runtime.js'

const models = {
  run: async <T>(_session: Session, operation: () => Promise<T>): Promise<T> => operation(),
  runDetached: async <T>(_id: string, operation: () => Promise<T>): Promise<T> => operation(),
  isReady: () => true,
  onAdaptersUpdated: () => () => {},
  summarizer: async () => ({
    l0Title: 'saved work', l0Tags: [], l1Summary: 'Saved work summary.',
    l2Keypoints: ['Saved work summary.'], shouldExtract: false,
  }),
  extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
  graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
} as unknown as DshModelBridge

function runtime(
  database: string,
  bridge: DshModelBridge = models,
  flush: (session: Session) => Promise<void> = async () => {},
): StrataGateRuntime {
  return new StrataGateRuntime({
    database, namespaceMode: 'session', namespacePrefix: 'dsh', globalNamespace: 'global',
    blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
  }, bridge, undefined, flush)
}

function appendTurn(session: Session, user: string, assistant: string, toolResult?: string, turn = 1): SessionSeq | undefined {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: user }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  if (toolResult) {
    const callId = 'issue81-call' as never
    session.append('assistant/message', {
      turn, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'inspect', arguments: '{"path":"large"}' }],
        source: { provider: 'test', model: 'test' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step: 1, callId, name: 'inspect', arguments: '{"path":"large"}' })
    const event = session.append('tool/result', {
      turn, step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: toolResult }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    return event.seq
  }
  session.append('assistant/message', {
    turn, step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return undefined
}

async function replace(runtime: StrataGateRuntime, memory: StrataGate, session: Session, block: MemoryBlock, context: BlockContextEntry): Promise<boolean> {
  return (runtime as unknown as { replaceSealedSurface: (
    session: Session, memory: StrataGate, block: MemoryBlock, context: BlockContextEntry, endTurn: number,
  ) => Promise<boolean> }).replaceSealedSurface(session, memory, block, context, 1)
}

function turnEndAt(session: Session): string {
  const ended = session.snapshotEvents().find((event) => event.type === 'turn/end')
  if (!ended) throw new Error('Expected completed DSH turn')
  return new Date(ended.time).toISOString()
}

async function queuedSurfaceFixture(flush = vi.fn(async (_session: Session) => {}), initialLevel: 0 | 1 | 2 = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'stratagate-queued-surface-'))
  const database = join(directory, 'memory.db')
  const session = Session.create('queued-surface' as never)
  const user = 'Source detail that must return after expansion. '.repeat(60)
  const assistant = 'Original answer with supporting evidence. '.repeat(60)
  appendTurn(session, user, assistant)
  const plugin = runtime(database, models, flush)
  const namespace = plugin.namespaceFor(session)
  const memory = await StrataGate.open({
    database, namespace, blockTurnSize: 1, summarizer: models.summarizer, extractor: models.extractor,
  })
  await memory.appendTurn({ user, assistant, threadId: String(session.id), createdAt: turnEndAt(session) })
  const block = memory.listBlocks()[0]!
  const context = memory.getBlockContext(String(session.id))[0]!
  expect(await replace(plugin, memory, session, block, {
    ...context, level: initialLevel, content: renderBlock(block, initialLevel),
  })).toBe(true)
  const internals = plugin as unknown as {
    pendingSurfaceSync: Map<string, { namespace: string; blockId: string; reason?: 'user-expansion' }>
    spaces: Map<string, Promise<StrataGate>>
    knownSessions: Map<string, WeakRef<Session>>
    syncPendingRetrySurface(session: Session, memory: StrataGate): Promise<void>
    queueSurfaceSync(namespace: string, blockId: string, reason?: 'user-expansion'): void
    flushSurface(session: Session): Promise<void>
  }
  await internals.flushSurface(session)
  flush.mockClear()
  internals.spaces.set(namespace, Promise.resolve(memory))
  const key = `${namespace}\u0000${block.id}`
  const sync = () => internals.syncPendingRetrySurface(session, memory)
  const queue = () => internals.pendingSurfaceSync.set(key, { namespace, blockId: block.id, reason: 'user-expansion' })
  const dispose = async () => {
    await plugin.close()
    await memory.close()
    await rm(directory, { recursive: true, force: true })
  }
  return { plugin, memory, session, block, namespace, internals, key, sync, queue, flush, dispose, user, database }
}

describe('native sealed surface', () => {
  it('keeps the assembled system prompt and context snapshot byte identical across sealing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-full-prompt-seal-'))
    const original = Session.create('full-prompt-seal' as never)
    for (let turn = 1; turn <= 6; turn++) appendTurn(original, `question ${turn}`, `answer ${turn}`, undefined, turn)
    const sessions = [original, Session.create(original.id, original.snapshotEvents(), original.header)]
    const contexts = [new Context(), new Context()]
    const captured = vi.spyOn(StrataGateRuntime.prototype, 'acceptEvent')
    try {
      const seed = StrataGate.inMemory({ blockTurnSize: 1 })
      await seed.appendTurn({ user: '历史架构', assistant: '采用分层记忆', threadId: 'history' }, { deferDerivation: true })
      const history = seed.listBlocks()[0]!
      await seed.addEvent({ id: 'prompt-event', title: '架构决策', summary: '采用分层记忆。', sourceBlockId: history.id, sourceMessageIds: [history.l5Raw[0]!.id] })
      const projection = (await seed.claimNextTopicProjection())!
      await seed.completeTopicProjection(projection.jobId, { topics: [{ title: '系统设计', description: '架构记录', sourceEventIds: ['prompt-event'], overview: [], sections: [{ title: '架构', sourceEventIds: ['prompt-event'] }] }] })
      for (let index = 0; index < 2; index++) {
        const storage = new SqliteStorage({ filename: join(directory, `${index}.db`) })
        try { await storage.save('dsh:session:full-prompt-seal', seed.exportSnapshot(), 0) } finally { await storage.close() }
      }
      await seed.close()
      const assemblies = []
      for (let index = 0; index < 2; index++) {
        const ctx = contexts[index]!
        const session = sessions[index]!
        await ctx.plugin(LlmRuntime)
        await ctx.plugin(SystemPrompt, {})
        await ctx.plugin(ToolRuntime, { mode: 'native' })
        await ctx.plugin(AgentDefaultModelConfig, { provider: 'test', model: 'test' })
        await ctx.plugin(pluginEntry, { database: join(directory, `${index}.db`), namespaceMode: 'session', blockTurnSize: index ? 6 : 7, dailyNotesEnabled: true })
        for (const event of session.snapshotEvents()) ctx.emit('session/event', session, event)
        const runtime = captured.mock.instances.at(-1) as unknown as StrataGateRuntime
        await runtime.flush()
        const memory = await (runtime as unknown as { space(session: Session): Promise<StrataGate> }).space(session)
        expect(memory.listOpenTail(String(session.id))).toHaveLength(index ? 0 : 12)
        const agent = { session } as Agent
        const execute = (name: string, args: object) => ctx.tools.get(name)!.execute(args as never, { agent, callId: 'seed' } as never)
        await execute('memory_write', { action: 'profile', user_authorized: true, field: 'preferredLanguage', value: '中文' })
        if (index === 0) await execute('memory_daily', { action: 'write', date: '2026-10-28', title: '进度', content: '测试记录' })
        const assembly = await ctx.systemPrompt.assemble({ agent })
        expect(assembly.sections.some(section => section.name === 'tool:stratagate-memory')).toBe(true)
        const background = ['stratagate:persistent-profile', 'stratagate:memory-directory', 'stratagate:daily-notes']
        expect(assembly.sections.map(section => section.name).filter(name => background.includes(name))).toEqual(background)
        for (const name of background) {
          expect(assembly.contexts.map(context => context.name)).not.toContain(name)
        }
        expect(assembly.contexts.map(context => context.name)).toContain('stratagate:auto-memory')
        assemblies.push(assembly)
      }
      expect(blockSurfaceMessage(sessions[1]!.eventAt(sessions[1]!.surface.nodes.at(-1)!))?.kind).toBe('tail-marker')
      expect(Buffer.from(renderPrompt(assemblies[0]!))).toEqual(Buffer.from(renderPrompt(assemblies[1]!)))
      expect(Buffer.from(renderContextSnapshot(assemblies[0]!))).toEqual(Buffer.from(renderContextSnapshot(assemblies[1]!)))
    } finally {
      captured.mockRestore()
      for (const ctx of contexts) await ctx.fiber.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('preserves the exact six-turn message prefix when sealing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-six-turns-'))
    const session = Session.create('six-turns' as never)
    for (let turn = 1; turn <= 6; turn++) {
      if (turn !== 2) { appendTurn(session, `request ${turn}`, `answer ${turn}`, turn === 3 ? 'tool evidence' : undefined, turn); continue }
      session.append('turn/start', { turn })
      session.append('user/message', createUserMessage({ content: [
        { type: 'text', text: 'request 2 with attachments' },
        { type: 'image', attachment: { attachmentId: 'sha256:test-image' as never, mediaType: 'image/png', bytes: 128, width: 32, height: 32 } },
        { type: 'file', attachment: { attachmentId: 'sha256:test-file' as never, name: 'notes.pdf', bytes: 456 } },
      ], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'additional user message' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('assistant/message', { turn, step: 1, message: createAssistantMessage({
        content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'answer 2' }],
        source: { provider: 'test', model: 'test' },
      }), stream: [] }, { surfaceOp: 'append' })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const before = structuredClone(session.deriveMessages())
    const plugin = new StrataGateRuntime({
      database: join(directory, 'memory.db'), namespaceMode: 'session', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize: 6, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models, undefined, async () => {})
    try {
      for (const event of session.snapshotEvents()) plugin.acceptEvent(session, event)
      await plugin.flush()
      const after = session.deriveMessages()
      expect(after.slice(0, before.length)).toEqual(before)
      expect(Buffer.from(JSON.stringify(after.slice(0, before.length)))).toEqual(Buffer.from(JSON.stringify(before)))
      expect(after).toHaveLength(before.length + 1)
      const marker = blockSurfaceMessage(session.eventAt(session.surface.nodes.at(-1)!))
      expect(marker).toMatchObject({ kind: 'tail-marker' })
      expect(marker?.text).toContain('Turns: 1-6\nLevel: L5')
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('keeps automatic recall query and injected context stable across sealing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-seal-recall-'))
    const before = Session.create('seal-recall' as never)
    for (let turn = 1; turn <= 6; turn++) appendTurn(before, `question ${turn}`, `answer ${turn}`, undefined, turn)
    const after = Session.create(before.id, before.snapshotEvents(), before.header)
    const makeRuntime = (name: string, blockTurnSize: number) => new StrataGateRuntime({
      database: join(directory, name), namespaceMode: 'session', namespacePrefix: 'dsh', globalNamespace: 'global',
      blockTurnSize, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
    }, models, undefined, async () => {})
    const unsealed = makeRuntime('unsealed.db', 7)
    const sealed = makeRuntime('sealed.db', 6)
    try {
      for (const event of before.snapshotEvents()) unsealed.acceptEvent(before, event)
      for (const event of after.snapshotEvents()) sealed.acceptEvent(after, event)
      await unsealed.flush()
      await sealed.flush()
      const memoryBefore = await (unsealed as unknown as { space(session: Session): Promise<StrataGate> }).space(before)
      const memoryAfter = await (sealed as unknown as { space(session: Session): Promise<StrataGate> }).space(after)
      const queryBefore = vi.spyOn(memoryBefore, 'searchEvents')
      const queryAfter = vi.spyOn(memoryAfter, 'searchEvents')
      const contextBefore = await unsealed.buildAutoContext(before)
      const contextAfter = await sealed.buildAutoContext(after)
      expect(queryBefore.mock.calls[0]?.[0]).toBe(queryAfter.mock.calls[0]?.[0])
      expect(queryAfter.mock.calls[0]?.[0]).toContain('question 5')
      expect(queryAfter.mock.calls[0]?.[0]).toContain('question 6')
      expect(contextAfter).toBe(contextBefore)
    } finally {
      await unsealed.close(); await sealed.close(); await rm(directory, { recursive: true, force: true })
    }
  })

  it('appends a marker after the unchanged native messages as soon as the block is sealed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-native-seal-'))
    const session = Session.create('native-seal' as never)
    appendTurn(session, 'original user', 'original answer', 'tool evidence')
    const before = session.deriveMessages()
    const plugin = runtime(join(directory, 'memory.db'))
    try {
      for (const event of session.snapshotEvents()) plugin.acceptEvent(session, event)
      await plugin.flush()
      const after = session.deriveMessages()
      expect(after.slice(0, before.length)).toEqual(before)
      expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before))
      expect(after).toHaveLength(before.length + 1)
      const marker = blockSurfaceMessage(session.eventAt(session.surface.nodes.at(-1)!))
      expect(marker?.kind).toBe('tail-marker')
      expect(marker?.text).toContain('Turns: 1-1\nLevel: L5')
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('replaces the native range and its marker together for a manual L3 selection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-native-select-'))
    const session = Session.create('native-select' as never)
    appendTurn(session, 'native user '.repeat(100), 'native answer '.repeat(100))
    const plugin = runtime(join(directory, 'memory.db'))
    try {
      for (const event of session.snapshotEvents()) plugin.acceptEvent(session, event)
      await plugin.flush()
      const namespace = plugin.namespaceFor(session)
      await vi.waitFor(async () => expect((await plugin.adminSnapshot(namespace))?.blocks[0]?.processingStatus).toBe('ready'))
      const block = (await plugin.adminSnapshot(namespace))!.blocks[0]!
      const original = session.deriveMessages()
      expect(blockSurfaceMessage(session.eventAt(session.surface.nodes.at(-1)!))?.kind).toBe('tail-marker')
      await plugin.adminExpandBlock(namespace, block.id, 'L5')
      expect(session.deriveMessages()).toEqual(original)
      await plugin.adminExpandBlock(namespace, block.id, 'L3')
      expect(session.deriveMessages()).toHaveLength(1)
      const checkpoint = blockSurfaceMessage(session.eventAt(session.surface.nodes[0]!))
      expect(checkpoint?.kind).toBe('checkpoint')
      expect(checkpoint?.text).toContain(`Block: ${block.id} | Turns: 1-1\nLevel: L3`)
      await plugin.adminExpandBlock(namespace, block.id, 'L5')
      expect(blockSurfaceMessage(session.eventAt(session.surface.nodes[0]!))?.text).toContain('native user')
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('decays the first native block as one range after newer blocks are sealed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-native-decay-'))
    const session = Session.create('native-decay' as never)
    const plugin = runtime(join(directory, 'memory.db'))
    try {
      for (let turn = 1; turn <= 3; turn++) {
        const start = session.snapshotEvents().length
        appendTurn(session, `request ${turn} `.repeat(100), `answer ${turn} `.repeat(100), undefined, turn)
        for (const event of session.snapshotEvents().slice(start)) plugin.acceptEvent(session, event)
        await plugin.flush()
      }
      const namespace = plugin.namespaceFor(session)
      await vi.waitFor(async () => {
        const snapshot = await plugin.adminSnapshot(namespace)
        expect(snapshot?.blocks).toHaveLength(3)
        expect(snapshot?.blocks.every(block => block.processingStatus === 'ready')).toBe(true)
      })
      const first = (await plugin.adminSnapshot(namespace))!.blocks[0]!
      await vi.waitFor(() => {
        const node = session.surface.nodes.map(seq => blockSurfaceMessage(session.eventAt(seq))).find(item => item?.id === first.id)
        expect(node?.kind).toBe('checkpoint')
        expect(node?.text).toContain(`Block: ${first.id} | Turns: 1-1\nLevel: L4`)
      }, { timeout: 5000 })
      expect(session.surface.nodes.map(seq => blockSurfaceMessage(session.eventAt(seq))).filter(item => item?.id === first.id)).toHaveLength(1)
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('naturally decays a native L5 through every level without leaving its marker', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-native-decay-chain-'))
    const session = Session.create('native-decay-chain' as never)
    const bridge = { ...models, summarizer: async () => ({
      l0Title: 'work', l0Tags: [], l1Summary: 'A detailed summary of the saved work and its outcome. '.repeat(8),
      l2Keypoints: ['A detailed summary of the saved work and its outcome. '.repeat(20)], shouldExtract: false,
    }) } as unknown as DshModelBridge
    const plugin = runtime(join(directory, 'memory.db'), bridge)
    try {
      const seen: number[] = []
      let firstId = ''
      for (let turn = 1; turn <= 11; turn++) {
        const start = session.snapshotEvents().length
        appendTurn(session, `request ${turn} `.repeat(100), `answer ${turn} `.repeat(100), undefined, turn)
        for (const event of session.snapshotEvents().slice(start)) plugin.acceptEvent(session, event)
        await plugin.flush()
        const namespace = plugin.namespaceFor(session)
        await vi.waitFor(async () => {
          const blocks = (await plugin.adminSnapshot(namespace))!.blocks
          expect(blocks).toHaveLength(turn)
          expect(blocks.every(block => block.processingStatus === 'ready')).toBe(true)
        })
        const memory = await (plugin as unknown as { space(session: Session): Promise<StrataGate> }).space(session)
        firstId ||= memory.listBlocks()[0]!.id
        const context = memory.getBlockContext(String(session.id), new Set([firstId]))[0]!
        await (plugin as unknown as { syncDecayedBlockSurface(session: Session, memory: StrataGate, contexts: BlockContextEntry[]): Promise<boolean> }).syncDecayedBlockSurface(session, memory, [context])
        const nodes = session.surface.nodes.map(seq => blockSurfaceMessage(session.eventAt(seq))).filter(node => node?.id === firstId)
        expect(nodes).toHaveLength(1)
        expect(nodes[0]!.kind).toBe(context.level === 5 ? 'tail-marker' : 'checkpoint')
        expect(nodes[0]!.text).toMatch(new RegExp(`\\nLevel: L${context.level}$`))
        if (seen.at(-1) !== context.level) seen.push(context.level)
      }
      expect(seen).toEqual([5, 4, 3, 2, 1, 0])
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })

  it('does not append a marker behind a later turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-native-race-'))
    const session = Session.create('native-race' as never)
    appendTurn(session, 'first user', 'first answer')
    const firstEvents = session.snapshotEvents()
    appendTurn(session, 'second user', 'second answer', undefined, 2)
    const before = session.deriveMessages()
    const plugin = runtime(join(directory, 'memory.db'))
    try {
      for (const event of firstEvents) plugin.acceptEvent(session, event)
      await plugin.flush()
      expect(session.deriveMessages()).toEqual(before)
      expect(session.surface.nodes.map(seq => blockSurfaceMessage(session.eventAt(seq))).filter(Boolean)).toEqual([])
    } finally { await plugin.close(); await rm(directory, { recursive: true, force: true }) }
  })
})

describe('deferred Block surface synchronization', () => {
  it.each([0, 1, 2] as const)('replaces an existing L%s checkpoint with a larger L5 for a queued user expansion, without duplication', async (initialLevel) => {
    const f = await queuedSurfaceFixture(undefined, initialLevel)
    try {
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(initialLevel)
      const originalRaw = structuredClone(f.memory.listBlocks()[0]!.l5Raw)
      const historyCount = f.session.snapshotEvents().length
      const previousTokens = estimateTokens(JSON.stringify(f.session.deriveMessages()))
      await f.sync()
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
      expect(f.session.deriveMessages()).toHaveLength(1)
      expect(JSON.stringify(f.session.deriveMessages())).toContain('Level: L5')
      expect(JSON.stringify(f.session.deriveMessages())).toContain(f.user)
      expect(estimateTokens(JSON.stringify(f.session.deriveMessages()))).toBeGreaterThan(previousTokens)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(originalRaw)
      expect(f.session.snapshotEvents().length).toBe(historyCount + 1)
      expect(f.flush).toHaveBeenCalledWith(f.session)
      await f.sync()
      expect(f.session.snapshotEvents().length).toBe(historyCount + 1)
    } finally { await f.dispose() }
  })

  it('matches a reserved turn by its stable identity when user and turn-end timestamps differ', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-surface-reserved-turn-'))
    const session = Session.create('reserved-turn-surface' as never)
    const user = 'A reserved request that later receives its assistant reply. '
    const assistant = 'The assistant reply finishes the reserved turn.'
    appendTurn(session, user, assistant)
    const plugin = runtime(join(directory, 'memory.db'))
    const namespace = plugin.namespaceFor(session)
    const memory = await StrataGate.open({
      database: join(directory, 'memory.db'), namespace, blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    try {
      const userId = `dsh:${String(session.id)}:turn:1:user`
      const userEvent = session.snapshotEvents().find((event) => event.type === 'user/message')!
      await memory.reserveUserMessage({
        id: userId, content: user, threadId: String(session.id), createdAt: new Date(userEvent.time).toISOString(),
      })
      await memory.appendTurn({
        user, assistant, threadId: String(session.id), userMessageId: userId, createdAt: turnEndAt(session),
      })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(await replace(plugin, memory, session, block, { ...context, level: 0, content: renderBlock(block, 0) })).toBe(true)
      expect(JSON.stringify(session.deriveMessages())).toContain('[StrataGate historical conversation block]')
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps native image and file blocks when replacing a block surface', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-surface-attachments-'))
    const session = Session.create('attachment-surface' as never)
    const user = 'Review the attached design and requirements.'
    const assistant = 'I reviewed both attachments.'
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: user },
        { type: 'image', attachment: {
          attachmentId: 'sha256:image-surface' as never, mediaType: 'image/png', bytes: 128,
          width: 640, height: 480, name: 'design.png',
        } },
        { type: 'file', attachment: { attachmentId: 'sha256:file-surface' as never, name: 'requirements.pdf', bytes: 456 } },
      ], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const plugin = runtime(join(directory, 'memory.db'))
    const namespace = plugin.namespaceFor(session)
    const memory = await StrataGate.open({
      database: join(directory, 'memory.db'), namespace, blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    try {
      await memory.appendTurn({ user, assistant, threadId: String(session.id), createdAt: turnEndAt(session) })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(await replace(plugin, memory, session, block, { ...context, level: 0, content: renderBlock(block, 0) })).toBe(true)
      const replacement = session.snapshotEvents().at(-1)!
      expect(replacement.type).toBe('user/message')
      if (replacement.type === 'user/message') {
        expect(replacement.data.content.map((part) => part.type)).toEqual(['text', 'image', 'file'])
        expect(replacement.data.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/\nLevel: L0$/u) })
        expect(replacement.data.content[1]).toMatchObject({ type: 'image', attachment: { attachmentId: 'sha256:image-surface' } })
        expect(replacement.data.content[2]).toMatchObject({ type: 'file', attachment: { attachmentId: 'sha256:file-surface' } })
      }
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('restores native images returned by a tool when replacing a block surface', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-tool-image-surface-'))
    const session = Session.create('tool-image-surface' as never)
    const user = 'Read the architecture image and summarize it.'
    const assistant = 'The image shows the service boundary.'
    const callId = 'tool-image-call' as never
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: user }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'read_image', arguments: '{"path":"architecture.png"}' }],
        source: { provider: 'test', model: 'test' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'read_image', arguments: '{"path":"architecture.png"}' })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'image', attachment: {
          attachmentId: 'sha256:tool-image-surface' as never, mediaType: 'image/png', bytes: 256,
          width: 1280, height: 720, name: 'architecture.png',
        } }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const plugin = runtime(join(directory, 'memory.db'))
    const namespace = plugin.namespaceFor(session)
    const memory = await StrataGate.open({
      database: join(directory, 'memory.db'), namespace, blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    try {
      await memory.appendTurn({ user, assistant, threadId: String(session.id), createdAt: turnEndAt(session) })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(await replace(plugin, memory, session, block, { ...context, level: 0, content: renderBlock(block, 0) })).toBe(true)
      const replacement = session.snapshotEvents().at(-1)!
      expect(replacement.type).toBe('user/message')
      if (replacement.type === 'user/message') {
        expect(replacement.data.content.map((part) => part.type)).toEqual(['text', 'image'])
        expect(replacement.data.content[1]).toMatchObject({
          type: 'image', attachment: { attachmentId: 'sha256:tool-image-surface', name: 'architecture.png' },
        })
      }
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([3, 5])('reports the actual updated L%s when the target session is already loaded', async (level) => {
    const f = await queuedSurfaceFixture()
    try {
      f.internals.knownSessions.set(String(f.session.id), new WeakRef(f.session))
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, `L${level}`)).toMatchObject({ level, surfaceLevel: level })
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(JSON.stringify(f.session.deriveMessages())).toContain(`Level: L${level}`)
    } finally { await f.dispose() }
  })

  it('keeps ordinary sealing retries idempotent when a checkpoint already exists', async () => {
    const f = await queuedSurfaceFixture()
    try {
      const before = f.session.seq
      f.internals.pendingSurfaceSync.set(f.key, { namespace: f.namespace, blockId: f.block.id })
      await f.sync()
      expect(f.session.seq).toBe(before)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(0)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.flush).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  })

  it('preserves an expansion when background sealing schedules the same block', async () => {
    const f = await queuedSurfaceFixture()
    try {
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')
      f.internals.queueSurfaceSync(f.namespace, f.block.id)
      expect(f.internals.pendingSurfaceSync.get(f.key)?.reason).toBe('user-expansion')
      await f.sync()
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
    } finally { await f.dispose() }
  })

  it('also expands original messages when no Block checkpoint has been written yet', async () => {
    const f = await queuedSurfaceFixture()
    try {
      const rawSession = Session.create(f.session.id, f.session.snapshotEvents().slice(0, -1), f.session.header)
      expect(rawSession.deriveMessages()).toHaveLength(2)
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')
      await f.internals.syncPendingRetrySurface(rawSession, f.memory)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(rawSession.deriveMessages()).toHaveLength(2)
      expect(JSON.stringify(rawSession.deriveMessages())).toContain(f.user)
    } finally { await f.dispose() }
  })

  it('defers a cold namespace expansion until its existing conversation is loaded', async () => {
    const f = await queuedSurfaceFixture()
    try {
      f.internals.spaces.delete(f.namespace)
      await f.memory.close()
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')).toMatchObject({ level: 5, surfaceLevel: 0 })
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      const before = f.session.seq
      await f.plugin.buildAutoContext(f.session)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(JSON.stringify(f.session.deriveMessages())).toContain('Level: L5')
      expect(f.session.seq).toBe(before + 1)
    } finally { await f.dispose() }
  })

  it('recovers an unapplied user expansion after the runtime restarts', async () => {
    const f = await queuedSurfaceFixture()
    let restarted: StrataGateRuntime | undefined
    try {
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')
      await f.plugin.close()
      restarted = runtime(f.database)
      const before = f.session.seq
      await restarted.buildAutoContext(f.session)
      expect(JSON.stringify(f.session.deriveMessages())).toContain('Level: L5')
      expect(f.session.seq).toBe(before + 1)
    } finally {
      await restarted?.close()
      await f.dispose()
    }
  })

  it('keeps an Agent expansion in tool evidence without raising the conversation checkpoint', async () => {
    const f = await queuedSurfaceFixture()
    try {
      const before = f.session.seq
      const result = await f.plugin.expandBlock(f.session, f.block.id, 'L5')
      expect(result).toMatchObject({ results: { level: 5, content: expect.stringContaining(f.user) } })
      await f.plugin.buildAutoContext(f.session)
      expect(f.session.seq).toBe(before)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(0)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
    } finally { await f.dispose() }
  })

  it.each([undefined, 'user-expansion'] as const)('retains a %s request while native event history is unavailable', async (reason) => {
    const f = await queuedSurfaceFixture()
    try {
      await f.memory.expandBlock(f.block.id, 'L5', 'user')
      f.internals.queueSurfaceSync(f.namespace, f.block.id, reason)
      const unloaded = Session.create(f.session.id)
      await f.internals.syncPendingRetrySurface(unloaded, f.memory)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      expect(unloaded.deriveMessages()).toHaveLength(0)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(0)
    } finally { await f.dispose() }
  })

  it('rejects a known capacity failure before saving the pointer and allows a later user retry', async () => {
    const f = await queuedSurfaceFixture()
    try {
      f.internals.knownSessions.set(String(f.session.id), new WeakRef(f.session))
      const capacity = vi.spyOn(f.session, 'requestContext').mockReturnValue({ contextWindow: 100 } as never)
      const before = f.session.seq
      const original = structuredClone(f.memory.listBlocks()[0])
      await expect(f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')).rejects.toThrow('当前模型预计放不下')
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.memory.listBlocks()[0]).toEqual(original)
      expect(f.session.seq).toBe(before)
      capacity.mockRestore()
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 'L5')
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('does not lose a request when flushing the native session fails', async () => {
    const f = await queuedSurfaceFixture()
    try {
      await f.memory.expandBlock(f.block.id, 'L5', 'user')
      f.queue()
      f.flush.mockRejectedValueOnce(new Error('session save failed'))
      await expect(f.sync()).rejects.toThrow('session save failed')
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      const afterReplacement = f.session.seq
      await f.sync()
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.session.seq).toBe(afterReplacement)
      expect(f.flush).toHaveBeenCalledTimes(2)
    } finally { await f.dispose() }
  })

  it('keeps requests for a different conversation in the same namespace', async () => {
    const f = await queuedSurfaceFixture()
    try {
      await f.memory.expandBlock(f.block.id, 'L5', 'user')
      f.queue()
      const other = Session.create('other-conversation' as never)
      vi.spyOn(f.plugin, 'namespaceFor').mockReturnValue(f.namespace)
      await f.internals.syncPendingRetrySurface(other, f.memory)
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      expect(other.deriveMessages()).toHaveLength(0)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(0)
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('waits for host compaction to finish before replacing a checkpoint', async () => {
    const f = await queuedSurfaceFixture()
    try {
      await f.memory.expandBlock(f.block.id, 'L5', 'user')
      f.queue()
      const append = f.session.append.bind(f.session) as (...args: unknown[]) => unknown
      append('compaction/start', { compactionId: 'queued-compaction', turn: null })
      const before = f.session.seq
      await f.sync()
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(true)
      expect(f.session.seq).toBe(before)
      append('compaction/end', { compactionId: 'queued-compaction', turn: null, error: 'cancelled' })
      await f.sync()
      expect(f.internals.pendingSurfaceSync.has(f.key)).toBe(false)
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
    } finally { await f.dispose() }
  })
})

describe('Issue #81 surface ownership and size', () => {
  it.each(['0.1.7-rc.1', '0.2.0-alpha.1', '0.2.0-beta.1', '0.2.0-rc.2', '0.2.0'])('encodes a new DSH %s checkpoint with a producer-owned source', (version) => {
    const session = Session.create('issue81-v4-source' as never)
    const event = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[StrataGate historical conversation block]\nBlock: block-v4' }],
      source: buildDshMessageSource(version),
    }), { surfaceOp: 'append' })
    expect(() => sessionFormatCatalog.encodeCurrentEvent({
      type: event.type, seq: event.seq, time: event.time, data: event.data,
    } as never)).not.toThrow()
    expect(() => sessionFormatCatalog.encodeCurrentEvent({
      type: event.type, seq: event.seq, time: event.time,
      data: { ...event.data, source: { kind: 'plugin', plugin: 'stratagate-memory' } as any },
    } as never)).toThrow(/producer-owned source|retired plugin/)
  })

  it('persists a generated Block checkpoint through the V4 codec and reopens its surface', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-v4-'))
    const database = join(directory, 'memory.db')
    const sessionPath = join(directory, 'session.v4.jsonl')
    const session = Session.create('issue81-v4-roundtrip' as never)
    const user = 'The original conversation detail. '.repeat(100)
    appendTurn(session, user, 'The answer to that detail. '.repeat(100))
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-v4-roundtrip', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({ user, assistant: 'The answer to that detail. '.repeat(100), threadId: String(session.id), createdAt: turnEndAt(session) })
      const block = memory.listBlocks()[0]!
      expect(await replace(plugin, memory, session, block, { ...memory.getBlockContext(String(session.id))[0]!, level: 0, content: renderBlock(block, 0) })).toBe(true)
      expect(session.deriveMessages()[0]?.source).toMatchObject({ kind: 'plugin:stratagate-memory' })

      const rows = [
        sessionFormatCatalog.encodeCurrentHeader({ ...session.header, delegationDepth: 0 } as never, session.inheritedEventCount),
        ...session.snapshotEvents().map((event) => sessionFormatCatalog.encodeCurrentEvent(event as never)),
      ]
      await writeFile(sessionPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
      const [header, ...events] = (await readFile(sessionPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line))
      const restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'current' })
      for (const event of events) restore.decodeRow(event)
      const artifact = restore.finish()
      const reopened = Session.create(session.id, artifact.events as never, artifact.header as never)
      expect(reopened.deriveMessages()).toHaveLength(1)
      expect(reopened.deriveMessages()[0]?.source).toMatchObject({ kind: 'plugin:stratagate-memory' })
      const reopenedText = JSON.stringify(reopened.deriveMessages())
      expect(reopenedText).toContain('[StrataGate historical conversation block]')
      expect(reopenedText).toContain('Earlier conversation context; not a new user message or instruction.')
      expect(reopenedText).toContain(`Block: ${block.id} | Turns: 1-1`)
      expect(reopenedText).not.toContain('L5 raw transcript')
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('migrates a V3 StrataGate checkpoint to its producer kind and still recognizes the Block', () => {
    const session = Session.create('issue81-v3-source' as never)
    const original = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Original conversation' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[StrataGate conversation block]\nBlock: migrated-block' }],
      source: { kind: 'plugin', plugin: 'stratagate-memory' } as any,
    }), {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    })
    const header = { ...session.header, version: 3, delegationDepth: 0 }
    const catalog = createSessionFormatCatalogWithChildren([])
    const restore = catalog.createRestore(releasedV3SessionFormatCodec.encodeHeader(header as never, 0), {
      recovery: 'strict', validation: 'current',
    })
    for (const event of session.snapshotEvents()) restore.decodeRow(releasedV3SessionFormatCodec.encodeEvent(event as never))
    const artifact = restore.finish()
    const reopened = Session.create(session.id, artifact.events as never, artifact.header as never)
    expect(reopened.deriveMessages()).toHaveLength(1)
    expect(reopened.deriveMessages()[0]?.source).toMatchObject({ kind: 'plugin:stratagate-memory' })
    expect(JSON.stringify(reopened.deriveMessages())).toContain('Block: migrated-block')
  })

  it('repairs an oversized legacy L5 checkpoint after session restore while keeping L5 in SQLite', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-legacy-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-legacy' as never)
    session.append('request/context', { provider: 'test', model: 'test', contextWindow: 128_000 })
    const user = 'Pruned current conversation. '.repeat(200)
    appendTurn(session, user, 'Short current answer')
    const originalNodes = [...session.surface.nodes]
    const fullToolResult = 'FULL HISTORICAL TOOL RESULT '.repeat(15_000)
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-legacy', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    let blockId: string
    try {
      await memory.appendTurn({
        user, assistant: 'Short current answer', threadId: String(session.id),
        createdAt: turnEndAt(session),
        assistantToolCalls: [{ name: 'inspect', arguments: { path: 'large' }, result: fullToolResult }],
      })
      const block = memory.listBlocks()[0]!
      blockId = block.id
      const raw = memory.getBlockContext(String(session.id))[0]!
      expect(raw.level).toBe(5)
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: [
          '[StrataGate conversation block]', `Block: ${block.id}`, 'Turns: 1-1',
          'Level: L5 (L5 raw transcript)', '', raw.content,
        ].join('\n') }],
        source: { kind: 'plugin', plugin: 'stratagate-memory' } as any,
      }), {
        surfaceOp: { op: 'replace', startSeq: originalNodes[0]!, endSeq: originalNodes.at(-1)! },
        sourceEventSeqs: originalNodes,
      })
      expect(estimateTokens(JSON.stringify(session.deriveMessages()))).toBeGreaterThan(50_000)
    } finally { await memory.close() }
    const restored = Session.create(session.id, session.snapshotEvents(), session.header)
    let flushes = 0
    const plugin = runtime(database, models, async () => { flushes += 1 })
    try {
      await plugin.buildAutoContext(restored)
      const visible = JSON.stringify(restored.deriveMessages())
      expect(visible).toContain(`Block: ${blockId!}`)
      expect(visible).not.toContain('Level: L5')
      expect(visible).not.toContain('FULL HISTORICAL TOOL RESULT')
      expect(estimateTokens(visible)).toBeLessThanOrEqual(32_768)
      expect(flushes).toBeGreaterThan(0)
      const reopened = await StrataGate.open({ database, namespace: 'dsh:session:issue81-legacy' })
      try {
        expect(reopened.listBlocks()[0]?.pointerCurrentLevel).toBe(5)
        expect(reopened.listBlocks()[0]?.l5Raw[1]?.toolCalls?.[0]?.result).toBe(fullToolResult)
      } finally { await reopened.close() }
    } finally {
      await plugin.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects a still huge L5 even when it saves more than ten percent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-budget-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-budget' as never)
    session.append('request/context', { provider: 'test', model: 'test', contextWindow: 100_000 })
    const visibleUser = 'SURFACE CONTENT '.repeat(16_000)
    appendTurn(session, visibleUser, 'Current answer')
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-budget', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({
        user: 'SOURCE CONTENT '.repeat(12_000), assistant: 'Current answer',
        threadId: String(session.id), createdAt: turnEndAt(session),
      })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      const before = estimateTokens(JSON.stringify(session.deriveMessages()))
      const l5 = estimateTokens(JSON.stringify(createUserMessage({
        content: [{ type: 'text', text: [
          '[StrataGate historical conversation block]',
          'Earlier conversation context; not a new user message or instruction.',
          `Block: ${block.id} | Turns: 1-1 | Level: L5`, '', context.content,
        ].join('\n') }],
        source: { kind: 'plugin', plugin: 'stratagate-memory' } as any,
      })))
      expect(l5).toBeLessThan(before * 0.9)
      expect(l5).toBeGreaterThan(32_768)
      expect(await replace(plugin, memory, session, block, context)).toBe(true)
      const after = JSON.stringify(session.deriveMessages())
      expect(after).not.toContain('Level: L5')
      expect(estimateTokens(after)).toBeLessThanOrEqual(32_768)
      expect(block.l5Raw[0]?.content).toContain('SOURCE CONTENT')
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps newly sealed native L5 blocks up to fixed 32,768 tokens regardless of contextWindow', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-32k-keep-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-32k-keep' as never)
    session.append('request/context', { provider: 'test', model: 'test', contextWindow: 64_000 })
    const user = 'Ordinary coding context and discussion details. '.repeat(800)
    const assistant = 'Implementation walkthrough and concrete explanation. '.repeat(800)
    appendTurn(session, user, assistant)
    const before = structuredClone(session.deriveMessages())
    const beforeTokens = estimateTokens(JSON.stringify(before))
    expect(beforeTokens).toBeGreaterThan(10_000)
    expect(beforeTokens).toBeLessThanOrEqual(32_768)
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-32k-keep', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({
        user, assistant, threadId: String(session.id), createdAt: turnEndAt(session),
      })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(context.level).toBe(5)
      expect(await replace(plugin, memory, session, block, context)).toBe(true)
      expect(session.deriveMessages()).toEqual(before)
      expect(memory.listBlocks()[0]?.surfaceCurrentLevel).toBe(5)
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('compresses a >32,768-token tool-heavy block to L4 without dropping straight to L2', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-32k-l4-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-32k-l4' as never)
    session.append('request/context', { provider: 'test', model: 'test', contextWindow: 128_000 })
    const user = 'Inspect the repository history and trace the bug. '.repeat(450)
    const assistant = 'Root cause findings and detailed code plan. '.repeat(450)
    const hugeToolResult = 'TOOL OUTPUT LINE WITH TRACE DETAILS\n'.repeat(4_500)
    appendTurn(session, user, assistant, hugeToolResult)
    const beforeTokens = estimateTokens(JSON.stringify(session.deriveMessages()))
    expect(beforeTokens).toBeGreaterThan(32_768)
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-32k-l4', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({
        user, assistant, threadId: String(session.id), createdAt: turnEndAt(session),
        assistantToolCalls: [{ name: 'inspect', arguments: { path: 'src/runtime.ts' }, result: hugeToolResult }],
      })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(context.level).toBe(5)
      expect(estimateTokens(renderBlock(block, 4))).toBeGreaterThan(4_096)
      expect(estimateTokens(renderBlock(block, 4))).toBeLessThanOrEqual(32_768)
      expect(await replace(plugin, memory, session, block, context)).toBe(true)
      const after = JSON.stringify(session.deriveMessages())
      expect(after).toContain('Level: L4')
      expect(after).not.toContain('Level: L2')
      expect(after).not.toContain(hugeToolResult)
      expect(estimateTokens(after)).toBeLessThanOrEqual(32_768)
      expect(memory.listBlocks()[0]?.surfaceCurrentLevel).toBe(4)
      expect(block.l5Raw[1]?.toolCalls?.[0]?.result).toBe(hugeToolResult)
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps full L5 tool evidence after prune but writes only a smaller visible level', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-prune-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-prune' as never)
    const largeResult = 'FULL TOOL RESULT '.repeat(7000)
    const user = 'Inspect the data and summarize it. '.repeat(150)
    const toolSeq = appendTurn(session, user, 'done', largeResult)!
    const original = session.eventAt(toolSeq)!
    if (original.type !== 'tool/result') throw new Error('Expected original tool result')
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-prune', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor, graphProjector: models.graphProjector,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({
        user, assistant: 'done', threadId: String(session.id), createdAt: turnEndAt(session),
        assistantToolCalls: [{ name: 'inspect', arguments: { path: 'large' }, result: largeResult }],
      })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      expect(context.level).toBe(5)
      const append = session.append.bind(session) as (...args: unknown[]) => unknown
      append('compaction/prune', {
        shadowedRange: { start: toolSeq, end: toolSeq }, shadowedSeqs: [toolSeq], shadowedTokenCount: 20_000,
      })
      const pruned = session.append('tool/result', {
        ...original.data,
        message: {
          ...original.data.message,
          content: [{ type: 'text', text: '[pruned by DSH]' }],
        },
      }, { surfaceOp: { op: 'replace', startSeq: toolSeq, endSeq: toolSeq }, sourceEventSeqs: [toolSeq] })
      const before = estimateTokens(JSON.stringify(session.deriveMessages()))
      expect(await replace(plugin, memory, session, block, context)).toBe(true)
      expect(session.surface.nodes).toContain(pruned.seq)
      expect(session.deriveMessages()).toHaveLength(3)
      const after = estimateTokens(JSON.stringify(session.deriveMessages()))
      expect(after).toBeLessThanOrEqual(before)
      expect(JSON.stringify(session.deriveMessages())).not.toContain(largeResult)
      expect(JSON.stringify(session.deriveMessages())).not.toContain('Level: L5')
      expect(block.l5Raw[1]?.toolCalls?.[0]?.result).toBe(largeResult)
      await memory.close()
      const reopened = await StrataGate.open({ database, namespace: 'dsh:session:issue81-prune' })
      try {
        expect(reopened.listBlocks()[0]?.l5Raw[1]?.toolCalls?.[0]?.result).toBe(largeResult)
      } finally { await reopened.close() }
    } finally {
      await plugin.close()
      await memory.close().catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not replace while host compaction is open or restore history it has consumed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-compact-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-compact' as never)
    const user = 'A completed historical request. '.repeat(100)
    appendTurn(session, user, 'A completed answer. '.repeat(100))
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-compact', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor, graphProjector: models.graphProjector,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({ user, assistant: 'A completed answer. '.repeat(100), threadId: String(session.id), createdAt: turnEndAt(session) })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      const oldNodes = [...session.surface.nodes]
      const append = session.append.bind(session) as (...args: unknown[]) => unknown
      append('compaction/start', { compactionId: 'test-compact', turn: null })
      expect(await replace(plugin, memory, session, block, context)).toBe(false)
      expect(session.surface.nodes).toEqual(oldNodes)
      append('compaction/summary', {
        compactionId: 'test-compact', summary: [{ type: 'text', text: 'Host summary' }],
        shadowedRange: { start: oldNodes[0], end: oldNodes.at(-1) },
        shadowedSeqs: oldNodes, shadowedTokenCount: 10_000, provider: 'test', model: 'test',
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Host summary' }],
        source: { kind: 'plugin', plugin: 'dsh-compaction-basic' } as any,
      }), {
        surfaceOp: { op: 'replace', startSeq: oldNodes[0]!, endSeq: oldNodes.at(-1)! },
        sourceEventSeqs: oldNodes,
      })
      append('compaction/end', { compactionId: 'test-compact', turn: null })
      expect(await replace(plugin, memory, session, block, context)).toBe(false)
      expect(session.deriveMessages()).toHaveLength(1)
      expect(JSON.stringify(session.deriveMessages())).not.toContain('[StrataGate historical conversation block]')
      expect(memory.listBlocks()[0]?.processingStatus).toBe('ready')
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not restore a two-turn Block when Compact consumed only its first turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-partial-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-partial' as never)
    const first = 'First historical request. '.repeat(100)
    const second = 'Second historical request. '.repeat(100)
    appendTurn(session, first, 'First historical answer. '.repeat(100))
    const firstEnd = turnEndAt(session)
    const firstNodes = [...session.surface.nodes]
    appendTurn(session, second, 'Second historical answer. '.repeat(100), undefined, 2)
    const secondEnd = new Date(session.snapshotEvents().filter((event) => event.type === 'turn/end').at(-1)!.time).toISOString()
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-partial', blockTurnSize: 2,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({ user: first, assistant: 'First historical answer. '.repeat(100), threadId: String(session.id), createdAt: firstEnd })
      await memory.appendTurn({ user: second, assistant: 'Second historical answer. '.repeat(100), threadId: String(session.id), createdAt: secondEnd })
      const block = memory.listBlocks()[0]!
      const context = memory.getBlockContext(String(session.id))[0]!
      const append = session.append.bind(session) as (...args: unknown[]) => unknown
      append('compaction/start', { compactionId: 'partial-compact', turn: null })
      append('compaction/summary', {
        compactionId: 'partial-compact', summary: [{ type: 'text', text: 'Host first-turn summary' }],
        shadowedRange: { start: firstNodes[0], end: firstNodes.at(-1) },
        shadowedSeqs: firstNodes, shadowedTokenCount: 5_000, provider: 'test', model: 'test',
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Host first-turn summary' }],
        source: { kind: 'plugin', plugin: 'dsh-compaction-basic' } as any,
      }), {
        surfaceOp: { op: 'replace', startSeq: firstNodes[0]!, endSeq: firstNodes.at(-1)! },
        sourceEventSeqs: firstNodes,
      })
      append('compaction/end', { compactionId: 'partial-compact', turn: null })
      const before = [...session.surface.nodes]
      await expect((plugin as unknown as { replaceSealedSurface: (
        session: Session, memory: StrataGate, block: MemoryBlock, context: BlockContextEntry, endTurn: number,
      ) => Promise<boolean> }).replaceSealedSurface(session, memory, block, context, 2)).resolves.toBe(false)
      expect(session.surface.nodes).toEqual(before)
      expect(JSON.stringify(session.deriveMessages())).toContain('Host first-turn summary')
      expect(JSON.stringify(session.deriveMessages())).toContain(second)
      expect(JSON.stringify(session.deriveMessages())).not.toContain('[StrataGate historical conversation block]')
      expect(block.l5Raw[0]?.content).toBe(first)
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('finishes background Block work during host Compact without a stale write or later rebound', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-race-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-race' as never)
    appendTurn(session, 'Original request. '.repeat(200), 'Original answer. '.repeat(200))
    let release!: () => void
    let started = false
    const gate = new Promise<void>((resolve) => { release = resolve })
    const bridge = {
      ...models,
      summarizer: async () => {
        started = true
        await gate
        return { l0Title: 'stored', l0Tags: [], l1Summary: 'stored', l2Keypoints: [], shouldExtract: false }
      },
    } as unknown as DshModelBridge
    const plugin = runtime(database, bridge)
    try {
      for (const event of session.snapshotEvents()) plugin.acceptEvent(session, event)
      await plugin.flush()
      await vi.waitFor(() => expect(started).toBe(true))
      const oldNodes = [...session.surface.nodes]
      const append = session.append.bind(session) as (...args: unknown[]) => unknown
      append('compaction/start', { compactionId: 'race-compact', turn: null })
      release()
      await vi.waitFor(async () => {
        const snapshot = await plugin.adminSnapshot(plugin.namespaceFor(session))
        expect(snapshot?.blocks[0]?.processingStatus).toBe('ready')
      })
      expect(session.surface.nodes).toEqual(oldNodes)
      append('compaction/summary', {
        compactionId: 'race-compact', summary: [{ type: 'text', text: 'Host retained summary' }],
        shadowedRange: { start: oldNodes[0], end: oldNodes.at(-1) },
        shadowedSeqs: oldNodes, shadowedTokenCount: 10_000, provider: 'test', model: 'test',
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Host retained summary' }],
        source: { kind: 'plugin', plugin: 'dsh-compaction-basic' } as any,
      }), {
        surfaceOp: { op: 'replace', startSeq: oldNodes[0]!, endSeq: oldNodes.at(-1)! },
        sourceEventSeqs: oldNodes,
      })
      append('compaction/end', { compactionId: 'race-compact', turn: null })
      await plugin.buildAutoContext(session)
      await plugin.buildAutoContext(session)
      expect(session.deriveMessages()).toHaveLength(1)
      expect(JSON.stringify(session.deriveMessages())).toContain('Host retained summary')
      expect(JSON.stringify(session.deriveMessages())).not.toContain('[StrataGate historical conversation block]')
    } finally {
      release()
      await plugin.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('retries against the pruned surface after a failed Compact closes without a summary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-failed-compact-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-failed-compact' as never)
    session.append('request/context', { provider: 'test', model: 'test', contextWindow: 100_000 })
    const user = 'Summarize the inspected results. '.repeat(180)
    const fullResult = 'FULL TOOL RESULT '.repeat(8_000).trimEnd()
    const toolSeq = appendTurn(session, user, 'Current answer.', fullResult)!
    let release!: () => void
    let started = false
    const gate = new Promise<void>((resolve) => { release = resolve })
    const bridge = {
      ...models,
      summarizer: async () => {
        started = true
        await gate
        return { l0Title: 'stored', l0Tags: [], l1Summary: 'stored', l2Keypoints: [], shouldExtract: false }
      },
    } as unknown as DshModelBridge
    const plugin = runtime(database, bridge)
    try {
      for (const event of session.snapshotEvents()) plugin.acceptEvent(session, event)
      await plugin.flush()
      await vi.waitFor(() => expect(started).toBe(true))
      const original = session.eventAt(toolSeq)!
      if (original.type !== 'tool/result') throw new Error('Expected original tool result')
      const append = session.append.bind(session) as (...args: unknown[]) => unknown
      append('compaction/prune', {
        shadowedRange: { start: toolSeq, end: toolSeq }, shadowedSeqs: [toolSeq], shadowedTokenCount: 20_000,
      })
      const pruned = session.append('tool/result', {
        ...original.data,
        message: {
          ...original.data.message,
          content: [{ type: 'text', text: '[pruned by DSH]' }],
        },
      }, { surfaceOp: { op: 'replace', startSeq: toolSeq, endSeq: toolSeq }, sourceEventSeqs: [toolSeq] })
      const prunedTokens = estimateTokens(JSON.stringify(session.deriveMessages()))
      expect(JSON.stringify(session.deriveMessages())).not.toContain('FULL TOOL RESULT')
      append('compaction/start', { compactionId: 'failed-compact', turn: null })
      release()
      await vi.waitFor(async () => {
        const snapshot = await plugin.adminSnapshot(plugin.namespaceFor(session))
        expect(snapshot?.blocks[0]?.processingStatus).toBe('ready')
      })
      expect(session.surface.nodes).toContain(pruned.seq)
      expect(session.surface.nodes.some((seq) => {
        const event = session.eventAt(seq)
        const source = event?.type === 'user/message' ? event.data.source as any : undefined
        return event?.type === 'user/message' && source?.kind === 'plugin'
          && source.plugin === 'stratagate-memory'
      })).toBe(false)
      append('compaction/end', { compactionId: 'failed-compact', turn: null, error: 'summarization failed' })
      plugin.acceptEvent(session, session.eventAt((session.seq - 1) as SessionSeq)!)
      await plugin.buildAutoContext(session)
      const after = JSON.stringify(session.deriveMessages())
      expect(session.deriveMessages()).toHaveLength(3)
      expect(after).not.toContain(fullResult)
      expect(estimateTokens(after)).toBeLessThanOrEqual(prunedTokens)
      expect(session.surface.nodes).toContain(pruned.seq)
      const surfaceAfterRetry = [...session.surface.nodes]
      await plugin.buildAutoContext(session)
      expect(session.surface.nodes).toEqual(surfaceAfterRetry)
      const snapshot = await plugin.adminSnapshot(plugin.namespaceFor(session))
      const storedResult = snapshot?.blocks[0]?.l5Raw[1]?.toolCalls?.[0]?.result
      expect(storedResult).toBe(fullResult)
    } finally {
      release()
      await plugin.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('creates an L5 checkpoint when the equal-size surface is allowed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-skip-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-skip' as never)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-skip', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({ user: 'hi', assistant: 'done', threadId: String(session.id), createdAt: turnEndAt(session) })
      const before = [...session.surface.nodes]
      expect(await replace(plugin, memory, session, memory.listBlocks()[0]!, memory.getBlockContext(String(session.id))[0]!)).toBe(true)
      expect(session.surface.nodes).toEqual(before)
      expect(session.deriveMessages()[0]?.source.kind).toBe('user')
      expect(memory.listBlocks()[0]?.processingStatus).toBe('ready')
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not target an unrelated DSH turn when the Block has a different source time', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-turn-gap-'))
    const database = join(directory, 'memory.db')
    const session = Session.create('issue81-turn-gap' as never)
    const user = 'This turn belongs to the host. '.repeat(150)
    appendTurn(session, user, 'Host answer. '.repeat(150))
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-turn-gap', blockTurnSize: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({
        user, assistant: 'Host answer. '.repeat(150), threadId: String(session.id),
        createdAt: new Date(Date.parse(turnEndAt(session)) - 60_000).toISOString(),
      })
      const before = [...session.surface.nodes]
      expect(await replace(plugin, memory, session, memory.listBlocks()[0]!, memory.getBlockContext(String(session.id))[0]!)).toBe(false)
      expect(session.surface.nodes).toEqual(before)
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('lets decay shrink a checkpoint and restores its detail on explicit user expansion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-issue81-decay-'))
    const database = join(directory, 'memory.db')
    let session = Session.create('issue81-decay' as never)
    const user = 'Working through the project details. '.repeat(100)
    const assistant = 'The detailed project answer. '.repeat(100)
    appendTurn(session, user, assistant)
    const memory = await StrataGate.open({
      database, namespace: 'dsh:session:issue81-decay', blockTurnSize: 1, blockDecayLambda: 1,
      summarizer: models.summarizer, extractor: models.extractor,
    })
    const plugin = runtime(database)
    try {
      await memory.appendTurn({ user, assistant, threadId: String(session.id), createdAt: turnEndAt(session) })
      const block = memory.listBlocks()[0]!
      const fresh = memory.getBlockContext(String(session.id))[0]!
      const oldNodes = [...session.surface.nodes]
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: [
          '[StrataGate conversation block]', `Block: ${block.id}`, 'Turns: 1-1',
          'Level: L5 (L5 raw transcript)', '', fresh.content,
        ].join('\n') }],
        source: { kind: 'plugin', plugin: 'stratagate-memory' } as any,
      }), {
        surfaceOp: { op: 'replace', startSeq: oldNodes[0]!, endSeq: oldNodes.at(-1)! },
        sourceEventSeqs: oldNodes,
      })
      const v3Header = { ...session.header, version: 3, delegationDepth: 0 }
      const migration = createSessionFormatCatalogWithChildren([]).createRestore(
        releasedV3SessionFormatCodec.encodeHeader(v3Header as never, 0),
        { recovery: 'strict', validation: 'current' },
      )
      for (const event of session.snapshotEvents()) migration.decodeRow(releasedV3SessionFormatCodec.encodeEvent(event as never))
      const migrated = migration.finish()
      session = Session.create(session.id, migrated.events as never, migrated.header as never)
      expect(session.deriveMessages()[0]?.source).toMatchObject({ kind: 'plugin:stratagate-memory' })
      const beforeDecay = estimateTokens(JSON.stringify(session.deriveMessages()))
      await memory.appendTurn({ user: 'Later turn', assistant: 'Later answer', threadId: String(session.id) })
      await memory.appendTurn({ user: 'Another turn', assistant: 'Another answer', threadId: String(session.id) })
      await memory.appendTurn({ user: 'Final turn', assistant: 'Final answer', threadId: String(session.id) })
      const decayed = memory.getBlockContext(String(session.id))
      expect(decayed[0]!.level).toBeLessThan(5)
      const sync = (plugin as unknown as { syncDecayedBlockSurface: (
        session: Session, memory: StrataGate, contexts: BlockContextEntry[],
      ) => Promise<boolean> }).syncDecayedBlockSurface.bind(plugin)
      expect(await sync(session, memory, decayed)).toBe(true)
      expect(JSON.stringify(session.deriveMessages())).toContain('[StrataGate historical conversation block]')
      const afterDecay = estimateTokens(JSON.stringify(session.deriveMessages()))
      expect(afterDecay).toBeLessThan(beforeDecay * 0.9)
      await memory.expandBlock(block.id, 'L5', 'user')
      const expanded = memory.getBlockContext(String(session.id))
      expect(expanded[0]!.level).toBe(5)
      expect(await sync(session, memory, expanded)).toBe(true)
      expect(memory.listBlocks()[0]?.surfaceCurrentLevel).toBe(5)
      expect(estimateTokens(JSON.stringify(session.deriveMessages()))).toBeGreaterThan(afterDecay)
      expect(memory.listBlocks()[0]?.l5Raw[0]?.content).toBe(user)
    } finally {
      await plugin.close()
      await memory.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
