import { createAssistantMessage, createDeveloperMessage, createSystemMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionSeq } from '@deepseek-ai/dsh-session'
import { estimateTokens, renderBlock, StrataGate } from '@diqier/stratagate'
import { dshMessageSource } from '../src/dsh-compatibility.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { surfaceRuntime, type SurfaceInternals } from './fixtures/surface-maintenance.js'

afterEach(() => vi.restoreAllMocks())

async function rawFixture(options: { leading?: 'system' | 'developer'; middle?: 'system' | 'developer' | 'foreign' | 'agent-instructions' | 'skill-catalog' | 'runtime-context' | 'time-context'; turns?: number; stableTurnIds?: boolean; toolResult?: string; recall?: string } = {}) {
  const errors: unknown[] = []
  const flush = vi.fn(async (_session: Session) => {})
  const plugin = surfaceRuntime(':memory:', flush, error => errors.push(error))
  const memory = StrataGate.inMemory({ blockTurnSize: options.turns ?? 1,
    summarizer: async () => ({ l0Title: 'Saved work', l0Tags: [], l1Summary: 'Saved summary', l2Keypoints: [], shouldExtract: false }),
  })
  const session = Session.create('surface-safety' as never)
  const protectedSeqs: SessionSeq[] = []
  function protect(kind: 'system' | 'developer' | 'foreign' | 'agent-instructions' | 'skill-catalog' | 'runtime-context' | 'time-context') {
    const header = kind === 'developer' ? session.append('request/header', {
      reason: 'initial', header: { config: { provider: 'test', model: 'test' }, tools: [{
        name: 'inspect', description: 'Keep this live tool definition', parameters: { type: 'object', properties: {} },
      }] },
    }) : undefined
    const event = kind === 'system'
      ? session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Keep system instructions') }, { surfaceOp: 'append' })
      : kind === 'developer'
        ? session.append('developer/message', { turn: 1, step: 1, headerSeq: header!.seq, message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'inspect' }] }) }, { surfaceOp: 'append' })
        : session.append('user/message', createUserMessage({
            content: [{ type: 'text', text: kind === 'runtime-context' ? '<system-reminder>\nStale context\n</system-reminder>' : kind === 'time-context' ? 'Time sampled while preparing turn 1, step 1: 2026-12-11T10:00:00+08:00' : `Keep ${kind}` }],
            source: { kind: kind === 'foreign' ? 'plugin:other' : kind } as never,
          }), { surfaceOp: 'append' })
    protectedSeqs.push(event.seq)
  }
  for (let turn = 1; turn <= (options.turns ?? 1); turn++) {
    session.append('turn/start', { turn })
    if (turn === 1 && options.leading) protect(options.leading)
    const user = 'Historical request and constraints. '.repeat(100)
    const assistant = 'Historical answer and evidence. '.repeat(100)
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    if (turn === 1 && options.middle) protect(options.middle)
    if (options.recall) session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Current runtime context.\n\n${options.recall}` }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'stratagate:auto-memory', text: options.recall }] } as never,
    }), { surfaceOp: 'append' })
    if (options.toolResult) {
      const callId = `inspect-${turn}` as never
      session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'inspect', arguments: '{}' }], source: { provider: 'test', model: 'test' },
      }) }, { surfaceOp: 'append' })
      session.append('tool/call', { turn, step: 1, callId, name: 'inspect', arguments: '{}' })
      session.append('tool/result', { turn, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: options.toolResult }], isError: false }) }, { surfaceOp: 'append' })
    }
    session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' } }) }, { surfaceOp: 'append' })
    const end = session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await memory.appendTurn({ user, assistant, threadId: String(session.id), createdAt: new Date(end.time).toISOString(),
      ...(options.stableTurnIds ? { userMessageId: `dsh:${String(session.id)}:turn:${turn}:user` } : {}),
      ...(options.toolResult ? { assistantToolCalls: [{ name: 'inspect', arguments: {}, result: options.toolResult }] } : {}),
    })
  }
  const namespace = plugin.namespaceFor(session)
  const internals = plugin as unknown as SurfaceInternals
  internals.spaces.set(namespace, Promise.resolve(memory))
  internals.knownSessions.set(String(session.id), new WeakRef(session))
  const block = memory.listBlocks()[0]!
  const raw = structuredClone(block.l5Raw)
  const mark = () => internals.markSurfaceDirty(session, memory)
  const run = () => internals.runSurfaceMaintenance(session)
  return { plugin, memory, session, namespace, internals, errors, flush, block, raw, protectedSeqs, mark, run,
    dispose: () => plugin.close() }
}

describe('safe native context replacement', () => {
  it.each([20_000, 32_000])('counts the %i-character recall once and preserves its provenance', async length => {
    const fixture = await rawFixture({ recall: '事'.repeat(length) })
    try {
      const original = structuredClone(fixture.session.deriveMessages())
      expect(original.reduce((total, message) => total + estimateTokens(JSON.stringify(message)), 0)).toBeGreaterThan(32_768)
      fixture.mark()
      await fixture.run()
      expect(fixture.errors).toEqual([])
      if (length === 20_000) {
        expect(fixture.session.deriveMessages()).toEqual(original)
        expect(fixture.memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
      } else {
        expect(fixture.memory.listBlocks()[0]!.surfaceCurrentLevel).toBeLessThan(5)
      }
      expect(fixture.memory.listBlocks()[0]!.l5Raw).toEqual(fixture.raw)
    } finally { await fixture.dispose() }
  })

  it.each(['system', 'developer'] as const)('applies a manual selection to raw first-turn history without replacing its %s message', async leading => {
    const f = await rawFixture({ leading })
    try {
      const original = structuredClone(f.session.deriveMessages()[0])
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)).toMatchObject({ surfaceSync: { status: 'applied' } })
      expect(f.session.deriveMessages()).toHaveLength(2)
      expect(f.session.deriveMessages()[0]).toEqual(original)
      expect(f.session.surface.nodes[0]).toBe(f.protectedSeqs[0])
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
      const restored = Session.create(f.session.id, f.session.snapshotEvents(), f.session.header)
      expect(restored.deriveMessages()).toEqual(f.session.deriveMessages())
    } finally { await f.dispose() }
  })

  it.each(['system', 'developer'] as const)('seals and expands the first turn while preserving its leading %s instructions', async leading => {
    const f = await rawFixture({ leading })
    try {
      const original = structuredClone(f.session.deriveMessages()[0])
      f.mark(); await f.run()
      expect(f.errors).toEqual([])
      expect(f.session.deriveMessages()).toHaveLength(3)
      expect(f.session.deriveMessages()[0]).toEqual(original)
      expect(f.session.surface.nodes[0]).toBe(f.protectedSeqs[0])
      expect(JSON.stringify(f.session.deriveMessages())).toContain(f.raw[0]!.content)
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)
      expect(f.session.deriveMessages()[0]).toEqual(original)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
      const restored = Session.create(f.session.id, f.session.snapshotEvents(), f.session.header)
      expect(restored.deriveMessages()).toEqual(f.session.deriveMessages())
    } finally { await f.dispose() }
  })

  it.each(['runtime-context', 'time-context'] as const)('replaces a sealed raw range cleanly when ephemeral %s messages are interleaved', async middle => {
    const f = await rawFixture({ leading: 'system', middle, turns: 2 })
    try {
      const originalSystem = structuredClone(f.session.deriveMessages()[0])
      f.mark(); await f.run()
      expect(f.errors).toEqual([])
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)
      expect(f.session.deriveMessages()).toHaveLength(2)
      expect(f.session.deriveMessages()[0]).toEqual(originalSystem)
      expect(JSON.stringify(f.session.deriveMessages()[1])).toContain(`Block: ${f.block.id} |`)
      expect(JSON.stringify(f.session.deriveMessages())).not.toContain('Stale context')
      expect(JSON.stringify(f.session.deriveMessages())).not.toContain('Time sampled while preparing')
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it.each(['runtime-context', 'time-context'] as const)('compresses a sealed range containing %s and its trailing marker without touching the next turn', async kind => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const f = await rawFixture({ leading: 'system', middle: kind, turns: 2, stableTurnIds: true })
    try {
      const block = f.block
      const marker = f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `[StrataGate historical conversation block]\nThe preceding turns ${block.startTurn}-${block.endTurn} are sealed as a historical conversation block.\nBlock: ${block.id} | Turns: ${block.startTurn}-${block.endTurn}\nLevel: L5` }],
        source: dshMessageSource('notice'),
      }), { surfaceOp: 'append' })
      f.session.append('turn/start', { turn: 3 })
      const current = f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Current turn context' }], source: { kind } as never,
      }), { surfaceOp: 'append' })
      f.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
      expect(await f.plugin.adminExpandBlock(f.namespace, block.id, 0)).toMatchObject({ surfaceSync: { status: 'applied' } })
      expect(f.session.surface.nodes).not.toContain(marker.seq)
      expect(f.session.surface.nodes).toContain(current.seq)
      const rendered = JSON.stringify(f.session.deriveMessages())
      expect(rendered).toContain('Current turn context')
      expect(rendered).toContain(`Block: ${block.id} |`)
      expect(rendered).not.toContain('Stale context')
      expect(rendered).not.toContain('Time sampled while preparing')
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
      expect(f.errors).toEqual([])
    } finally { await f.dispose() }
  })

  it.each(['runtime-context', 'time-context'] as const)('preserves current-turn %s outside the sealed block', async kind => {
    const f = await rawFixture({ middle: kind, turns: 2 })
    try {
      f.session.append('turn/start', { turn: 3 })
      const current = f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Current turn context' }], source: { kind } as never,
      }), { surfaceOp: 'append' })
      f.mark(); await f.run()
      expect(f.errors).toEqual([])
      expect(f.session.surface.nodes).toContain(current.seq)
      expect(JSON.stringify(f.session.deriveMessages())).toContain('Current turn context')
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it('keeps an entire raw range intact when system content is interleaved', async () => {
    const f = await rawFixture({ middle: 'system', turns: 2 })
    try {
      const before = structuredClone(f.session.deriveMessages())
      const seq = f.session.seq
      for (let pass = 0; pass < 4; pass++) { f.mark(); await f.run() }
      expect(f.errors).toEqual([])
      expect(f.session.seq).toBe(seq)
      expect(f.session.deriveMessages()).toEqual(before)
      expect(f.internals.pendingSurfaceSync.size).toBe(0)
      await expect(f.plugin.adminExpandBlock(f.namespace, f.block.id, 3)).rejects.toThrow('系统消息')
      expect(f.memory.listBlocks()[0]!.lastLiftedBy).not.toBe('user')
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it.each([
    'developer', 'foreign', 'agent-instructions', 'skill-catalog',
  ] as const)('switches a sealed raw range cleanly when %s content is interleaved', async middle => {
    const f = await rawFixture({ leading: 'system', middle, turns: 2 })
    try {
      const originalSystem = structuredClone(f.session.deriveMessages()[0])
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 3)).toMatchObject({
        level: 3, surfaceLevel: 3, surfaceSync: { status: 'applied' },
      })
      expect(f.session.deriveMessages()).toHaveLength(2)
      expect(f.session.deriveMessages()[0]).toEqual(originalSystem)
      expect(JSON.stringify(f.session.deriveMessages()[1])).toContain(`Block: ${f.block.id} |`)
      expect(JSON.stringify(f.session.deriveMessages()[1])).toContain('Level: L3')
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)).toMatchObject({
        level: 0, surfaceLevel: 0, surfaceSync: { status: 'applied' },
      })
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)).toMatchObject({
        level: 5, surfaceLevel: 5, surfaceSync: { status: 'applied' },
      })
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it('switches a sealed range with DSH 0.3 reminders, plugin notices, in-place replace notices, and non-human automatic turns', async () => {
    const f = await rawFixture({ leading: 'system', turns: 2 })
    try {
      // Simulate DSH 0.3 preset messages appended inside turns 1-2:
      // latest-reminder (with sections), skill-catalog, ptc-mode, model-selection,
      // retrieval-finalization instructions, and an in-place replaced context-workbench/notice.
      const events = f.session.snapshotEvents()
      const turn1User = events.find((e) => e.type === 'user/message' && e.data.source.kind === 'user')!
      const turn1Assistant = events.find((e) => e.type === 'assistant/message')!
      expect(turn1User).toBeDefined()
      expect(turn1Assistant).toBeDefined()
      // Create a fresh session with all DSH 0.3 interleaved events inside turns 1-2 plus a turn 3 replacement of a turn-1 notice.
      const s = Session.create('dsh-03-events' as never)
      const sys = s.append('system/message', { turn: 1, step: 1, message: createSystemMessage('System prompt') }, { surfaceOp: 'append' })
      const devHeader = s.append('request/header', {
        reason: 'initial',
        header: { config: { provider: 'test', model: 'test' }, tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }] },
      })
      const leadingDev = s.append('developer/message', {
        turn: 1, step: 1, headerSeq: devHeader.seq,
        message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'read' }] }),
      }, { surfaceOp: 'append' })
      const memory = StrataGate.inMemory({
        blockTurnSize: 2,
        summarizer: async () => ({ l0Title: 'DSH 0.3 block', l0Tags: [], l1Summary: 'Summary', l2Keypoints: ['- point'], shouldExtract: false }),
      })
      let noticeSeq!: SessionSeq
      for (const turn of [1, 2]) {
        s.append('turn/start', { turn })
        const user = `Turn ${turn} user request. `.repeat(60)
        const assistant = `Turn ${turn} assistant reply. `.repeat(60)
        s.append('user/message', createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        s.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>latest reminder</system-reminder>' }],
          source: { kind: 'latest-reminder', form: 'snapshot', sections: [{ name: 'time', text: 'now' }] } as never,
        }), { surfaceOp: 'append' })
        if (turn === 1) {
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'skills' }], source: { kind: 'skill-catalog' } as never }), { surfaceOp: 'append' })
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ptc' }], source: { kind: 'ptc-mode' } as never }), { surfaceOp: 'append' })
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'model' }], source: { kind: 'model-selection', form: 'notice' } as never }), { surfaceOp: 'append' })
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'citation guide' }], source: { kind: 'plugin:stratagate-memory', form: 'instructions' } as never }), { surfaceOp: 'append' })
          noticeSeq = s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'workbench notice v1' }], source: { kind: 'context-workbench', form: 'notice' } as never }), { surfaceOp: 'append' }).seq
        }
        s.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' } }) }, { surfaceOp: 'append' })
        const end = s.append('turn/end', { turn, reason: { kind: 'completed' } })
        await memory.appendTurn({
          user, assistant, threadId: String(s.id), createdAt: new Date(end.time).toISOString(),
          userMessageId: `dsh:${String(s.id)}:turn:${turn}:user`,
        })
        if (turn === 1) {
          // Non-human automatic turn between turn 1 and turn 2 (e.g. subagent notification).
          s.append('turn/start', { turn: 100 })
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Subagent settled' }], source: { kind: 'subagent-settled' } as never }), { surfaceOp: 'append' })
          s.append('assistant/message', { turn: 100, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: 'Acknowledged' }], source: { provider: 'test', model: 'test' } }) }, { surfaceOp: 'append' })
          s.append('turn/end', { turn: 100, reason: { kind: 'completed' } })
        }
      }
      // Turn 3 replaces turn 1's context-workbench notice in-place on the surface.
      s.append('turn/start', { turn: 3 })
      const turn3User = s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Current turn 3' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'workbench notice v2' }], source: { kind: 'context-workbench', form: 'notice' } as never }), {
        surfaceOp: { op: 'replace', startSeq: noticeSeq, endSeq: noticeSeq }, sourceEventSeqs: [noticeSeq],
      })
      s.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

      const ns = f.plugin.namespaceFor(s)
      f.internals.spaces.set(ns, Promise.resolve(memory))
      f.internals.knownSessions.set(String(s.id), new WeakRef(s))
      const block = memory.listBlocks()[0]!
      const switched = await f.plugin.adminExpandBlock(ns, block.id, 3)
      expect(switched).toMatchObject({ level: 3, surfaceLevel: 3, surfaceSync: { status: 'applied' } })
      // Leading system, leading developer, and turn 3 must remain intact.
      expect(s.surface.nodes).toContain(sys.seq)
      expect(s.surface.nodes).toContain(leadingDev.seq)
      expect(s.surface.nodes).toContain(turn3User.seq)
      const rendered = JSON.stringify(s.deriveMessages())
      expect(rendered).toContain('Level: L3')
      expect(rendered).toContain('Current turn 3')
      expect(rendered).not.toContain('workbench notice v2')
    } finally { await f.dispose() }
  })

  it('rejects switching when tool-call/tool-result pairing crosses the block boundary or host compacted via compact-checkpoint', async () => {
    const f = await rawFixture({ turns: 1 })
    try {
      // Case 1: orphan tool-call in block whose tool-result is in turn 2 outside the block.
      const s1 = Session.create('split-tool-call' as never)
      const memory1 = StrataGate.inMemory({
        blockTurnSize: 1,
        summarizer: async () => ({ l0Title: 'Split tool', l0Tags: [], l1Summary: 'Summary', l2Keypoints: [], shouldExtract: false }),
      })
      s1.append('turn/start', { turn: 1 })
      s1.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Run tool' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      s1.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: 'tool-call', id: 'cross-1' as never, name: 'inspect', arguments: '{}' }], source: { provider: 'test', model: 'test' },
      }) }, { surfaceOp: 'append' })
      const end1 = s1.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory1.appendTurn({
        user: 'Run tool', assistant: 'Called tool', threadId: String(s1.id), createdAt: new Date(end1.time).toISOString(),
        userMessageId: `dsh:${String(s1.id)}:turn:1:user`,
      })
      s1.append('turn/start', { turn: 2 })
      s1.append('tool/result', { turn: 2, step: 1, message: createToolResultMessage({ callId: 'cross-1' as never, content: [{ type: 'text', text: 'Late result' }], isError: false }) }, { surfaceOp: 'append' })
      s1.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      const ns1 = f.plugin.namespaceFor(s1)
      f.internals.spaces.set(ns1, Promise.resolve(memory1))
      f.internals.knownSessions.set(String(s1.id), new WeakRef(s1))
      await expect(f.plugin.adminExpandBlock(ns1, memory1.listBlocks()[0]!.id, 0)).rejects.toThrow('跨块边界')

      // Case 2: host compact-checkpoint shadows the block (DSH 0.3 style).
      const nodes = [...f.session.surface.nodes]
      f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Host compact checkpoint' }],
        source: { kind: 'compact-checkpoint' } as never,
      }), { surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes.at(-1)! }, sourceEventSeqs: nodes })
      await expect(f.plugin.adminExpandBlock(f.namespace, f.block.id, 3)).rejects.toThrow('已由 DeepSeek Harness 自动压缩')
      const liveStates = f.plugin.adminThreadBlockSurfaceStates(f.namespace, String(f.session.id), [f.block])
      expect(liveStates.get(f.block.id)).toEqual({ hostCompacted: true })
    } finally { await f.dispose() }
  })

  it('does not double-count sections on latest-reminder messages during capacity estimation', async () => {
    const f = await rawFixture({ turns: 1 })
    try {
      const payload = '事'.repeat(2400)
      f.session.append('turn/start', { turn: 2 })
      f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: payload }],
        source: { kind: 'latest-reminder', form: 'snapshot', sections: [{ name: 'reminder', text: payload }] } as never,
      }), { surfaceOp: 'append' })
      f.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      // Window large enough when latest-reminder is counted once, but too small if sections were double-counted.
      const singleCountTokens = estimateTokens(JSON.stringify(createUserMessage({
        content: [{ type: 'text', text: payload }], source: { kind: 'latest-reminder', form: 'snapshot' } as never,
      })))
      const rawBlockTokens = estimateTokens(JSON.stringify(createUserMessage({
        content: [{ type: 'text', text: renderBlock(f.block, 5) }], source: dshMessageSource(),
      })))
      const tightWindow = singleCountTokens + rawBlockTokens + 400
      f.session.append('request/context', { provider: 'test', model: 'test', contextWindow: tightWindow })
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)).toMatchObject({ surfaceSync: { status: 'applied' } })
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)).toMatchObject({ surfaceSync: { status: 'applied' } })
    } finally { await f.dispose() }
  })

  it.each(['direct', 'cause', 'surface-rule'] as const)('stops automatic retries immediately for a permanent %s failure', async kind => {
    const f = await rawFixture({ leading: 'system' })
    try {
      const deadline = Object.assign(new Error('Call deadline exceeded'), { retryable: false })
      const failure = kind === 'direct' ? deadline : kind === 'cause' ? new Error('host failure', { cause: deadline })
        : new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
      const save = vi.spyOn(f.memory, 'setBlockSurfaceLevels').mockRejectedValue(failure)
      f.mark(); await f.run()
      const state = f.internals.surfaceMaintenance.get(String(f.session.id))!
      expect(f.errors).toHaveLength(1)
      expect(state.timer).toBeUndefined()
      await f.run()
      f.mark(); await f.run()
      expect(save).toHaveBeenCalledTimes(1)
      save.mockRestore()
      // A new capacity/input state may retry the retained work.
      f.session.append('request/context', { provider: 'test', model: 'test', contextWindow: 64_000 })
      f.mark(); await f.run()
      expect(f.memory.listBlocks()[0]!.surfaceCurrentLevel).not.toBeNull()
      expect(f.flush).toHaveBeenCalledTimes(1)
    } finally { await f.dispose() }
  })

  it('contains a nonretryable native save failure and recovers without duplicating context', async () => {
    const f = await rawFixture({ leading: 'system' })
    try {
      f.flush.mockRejectedValueOnce(Object.assign(new Error('Call deadline exceeded'), { retryable: false }))
      f.mark(); await f.run()
      const seq = f.session.seq
      expect(f.errors).toHaveLength(1)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))!.timer).toBeUndefined()
      await f.run()
      expect(f.flush).toHaveBeenCalledTimes(1)
      // Explicit user action retries the retained save, using the actual surface.
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, f.memory.listBlocks()[0]!.surfaceCurrentLevel!)
      expect(f.flush).toHaveBeenCalledTimes(2)
      expect(f.session.seq).toBe(seq)
      expect(f.session.deriveMessages()).toHaveLength(3)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it('blocks request-path retries after an explicit save failure until reselection', async () => {
    const f = await rawFixture({ leading: 'system' })
    try {
      const deadline = Object.assign(new Error('Call deadline exceeded'), { retryable: false })
      f.flush.mockRejectedValueOnce(deadline)
      await expect(f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)).rejects.toThrow('Call deadline exceeded')
      expect(f.flush).toHaveBeenCalledTimes(1)
      expect(f.internals.pendingSurfaceSync.has(`${f.namespace}\u0000${f.block.id}`)).toBe(true)

      // A normal prompt must not replay the permanently failed native save.
      await f.plugin.buildAutoContext(f.session)
      expect(f.flush).toHaveBeenCalledTimes(1)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeDefined()

      // An explicit reselection clears the stop condition and retries the save.
      f.flush.mockResolvedValue(undefined)
      await f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)
      expect(f.flush).toHaveBeenCalledTimes(2)
      expect(f.internals.pendingSurfaceSync.has(`${f.namespace}\u0000${f.block.id}`)).toBe(false)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('wakes a blocked surface when the full context capacity changes', async () => {
    const f = await rawFixture({ leading: 'system' })
    try {
      const initial = f.session.append('request/context', { provider: 'test', model: 'small', contextWindow: 128_000 })
      f.plugin.acceptEvent(f.session, initial)
      f.flush.mockRejectedValueOnce(Object.assign(new Error('Call deadline exceeded'), { retryable: false }))
      f.mark(); await f.run()
      expect(f.flush).toHaveBeenCalledTimes(1)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeDefined()

      // Both 128K and 200K share the fixed 32,768-token checkpoint ceiling, so
      // the raw context window must still be part of the retry fingerprint.
      const changed = f.session.append('request/context', { provider: 'test', model: 'large', contextWindow: 200_000 })
      f.plugin.acceptEvent(f.session, changed)
      f.flush.mockResolvedValue(undefined)
      await f.run()
      expect(f.flush).toHaveBeenCalledTimes(2)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('wakes a blocked surface when header output or tool capacity changes', async () => {
    const f = await rawFixture({ leading: 'system' })
    try {
      const initial = f.session.append('request/header', {
        reason: 'initial', header: { config: { provider: 'test', model: 'test', maxTokens: 100 } },
      })
      f.plugin.acceptEvent(f.session, initial)
      f.flush.mockRejectedValueOnce(Object.assign(new Error('Call deadline exceeded'), { retryable: false }))
      f.mark(); await f.run()
      expect(f.flush).toHaveBeenCalledTimes(1)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeDefined()

      const changed = f.session.append('request/header', {
        reason: 'change', header: { config: { provider: 'test', model: 'test', maxTokens: 200 }, tools: [{
          name: 'inspect', description: 'Inspect context', parameters: { type: 'object', properties: {} },
        }] },
      })
      f.plugin.acceptEvent(f.session, changed)
      f.flush.mockResolvedValue(undefined)
      await f.run()
      expect(f.flush).toHaveBeenCalledTimes(2)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))?.blockedAt).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('does not suspend newer work when an older in-flight save fails', async () => {
    const f = await rawFixture({ leading: 'system' })
    let started!: () => void
    let reject!: (error: Error) => void
    const saving = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>((_resolve, fail) => { reject = fail })
    try {
      f.flush.mockImplementationOnce(async () => { started(); await gate })
      f.mark()
      const running = f.run()
      await saving
      const seq = f.session.seq
      f.session.append('request/context', { provider: 'test', model: 'test', contextWindow: 64_000 })
      f.mark()
      reject(Object.assign(new Error('Call deadline exceeded'), { retryable: false }))
      await running
      await f.run()
      expect(f.flush).toHaveBeenCalledTimes(2)
      expect(f.session.seq).toBe(seq + 1)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))!.dirty).toBe(false)
    } finally { await f.dispose() }
  })

  it('estimates capacity by surface membership after a tool result was replaced with a later event', async () => {
    const f = await rawFixture({ toolResult: 'Original large tool output. '.repeat(1500) })
    try {
      const original = f.session.snapshotEvents().find(event => event.type === 'tool/result')!
      if (original.type !== 'tool/result') throw new Error('Expected tool result')
      f.session.append('tool/result', { ...original.data, message: {
        ...original.data.message, content: [{ type: 'text', text: 'Shortened tool result. '.repeat(100) }],
      } }, { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
      const text = [
        '[StrataGate historical conversation block]',
        'Earlier conversation context; not a new user message or instruction.',
        `Block: ${f.block.id} | Turns: 1-1 | Level: L5`, '', renderBlock(f.block, 5),
      ].join('\n')
      const window = estimateTokens(JSON.stringify(createUserMessage({
        content: [{ type: 'text', text }], source: dshMessageSource(),
      }))) + 80
      f.session.append('request/context', { provider: 'test', model: 'test', contextWindow: window })
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)).toMatchObject({ surfaceSync: { status: 'applied' } })
      expect(estimateTokens(JSON.stringify(f.session.deriveMessages()))).toBeLessThanOrEqual(window)
      expect(f.session.deriveMessages()).toHaveLength(4)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose() }
  })

  it('bounds repeated transient failures without losing the native checkpoint or raw history', async () => {
    const f = await rawFixture()
    try {
      const save = vi.spyOn(f.memory, 'setBlockSurfaceLevels').mockRejectedValue(new Error('temporary save failure'))
      f.mark()
      for (let pass = 0; pass < 6; pass++) await f.run()
      expect(save).toHaveBeenCalledTimes(3)
      expect(f.errors).toHaveLength(3)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))!.timer).toBeUndefined()
      expect(f.session.deriveMessages()).toHaveLength(2)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
      save.mockRestore()
    } finally { await f.dispose() }
  })

  it('bounds the actual timer-driven retry loop after repeated host save failures', async () => {
    vi.useFakeTimers()
    const f = await rawFixture({ leading: 'system' })
    try {
      f.flush.mockRejectedValue(new Error('temporary host save failure'))
      f.mark()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(f.flush).toHaveBeenCalledTimes(3)
      expect(f.errors).toHaveLength(3)
      expect(f.internals.surfaceMaintenance.get(String(f.session.id))!.timer).toBeUndefined()
      expect(f.session.deriveMessages()).toHaveLength(3)
      expect(f.memory.listBlocks()[0]!.l5Raw).toEqual(f.raw)
    } finally { await f.dispose(); vi.useRealTimers() }
  })

  it('isolates a permanently non-replaceable block so other healthy blocks in the same session still compress', async () => {
    const f = await rawFixture({ leading: 'system' })
    try {
      // Seal seven more blocks so both block 1 (age=7) and block 2 (age=6) decay to L1/L2 (worthwhile reduction).
      for (const turn of [2, 3, 4, 5, 6, 7, 8]) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        f.session.append('turn/start', { turn })
        const userText = `Block ${turn} request and constraints. `.repeat(100)
        const assistantText = `Block ${turn} answer and evidence. `.repeat(100)
        f.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        f.session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: assistantText }], source: { provider: 'test', model: 'test' } }) }, { surfaceOp: 'append' })
        const end = f.session.append('turn/end', { turn, reason: { kind: 'completed' } })
        await f.memory.appendTurn({ user: userText, assistant: assistantText, threadId: String(f.session.id), createdAt: new Date(end.time).toISOString() })
      }
      const blocks = f.memory.listBlocks()
      expect(blocks).toHaveLength(8)
      const [firstBlock, secondBlock] = blocks
      expect(firstBlock!.surfaceCurrentLevel).toBe(5)
      expect(secondBlock!.surfaceCurrentLevel).toBe(5)

      // Simulate a permanent surface replace error on block 1 only, while block 2 succeeds.
      const originalAppend = f.session.append.bind(f.session)
      const appendSpy = vi.spyOn(f.session, 'append').mockImplementation(((type: any, payload: any, opts?: any) => {
        if (type === 'user/message' && JSON.stringify(payload).includes(firstBlock!.id)) {
          throw new Error('surface replace: synthetic permanent range mismatch for block 1')
        }
        return opts === undefined ? originalAppend(type, payload) : originalAppend(type, payload, opts)
      }) as typeof f.session.append)

      try {
        f.mark()
        await f.run()
        const updated = f.memory.listBlocks()
        expect(updated.find(b => b.id === firstBlock!.id)?.surfaceCurrentLevel).toBe(5)
        expect(updated.find(b => b.id === secondBlock!.id)?.surfaceCurrentLevel).toBeLessThan(5)
        const state = f.internals.surfaceMaintenance.get(String(f.session.id)) as unknown as {
          blockedAt?: string
          blockedBlocks?: Map<string, string>
        }
        expect(state?.blockedAt).toBeUndefined()
        expect(state?.blockedBlocks?.has(firstBlock!.id)).toBe(true)
        expect(state?.blockedBlocks?.has(secondBlock!.id)).toBe(false)
      } finally {
        appendSpy.mockRestore()
      }
    } finally { await f.dispose() }
  })

  it('excludes huge agent-instructions, skill-catalog, developer, and StrataGate instruction envelopes from Block L5 budget', async () => {
    const errors: unknown[] = []
    const flush = vi.fn(async (_session: Session) => {})
    const plugin = surfaceRuntime(':memory:', flush, error => errors.push(error))
    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'Short chat', l0Tags: [], l1Summary: 'Short summary', l2Keypoints: [], shouldExtract: false }),
    })
    const session = Session.create('host-budget-exclusion' as never)
    try {
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('System prompt. '.repeat(300)) }, { surfaceOp: 'append' })
      const header = session.append('request/header', {
        reason: 'initial',
        header: { config: { provider: 'test', model: 'test' }, tools: [{ name: 'inspect', description: 'Inspect', parameters: { type: 'object', properties: {} } }] },
      })
      session.append('turn/start', { turn: 1 })
      session.append('developer/message', {
        turn: 1, step: 1, headerSeq: header.seq,
        message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'inspect' }] }),
      }, { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Hi, quick question about the build.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const instructions = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Global and project agent instructions. '.repeat(1200) }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }), { surfaceOp: 'append' })
      const skills = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Available skills catalog entries. '.repeat(1200) }],
        source: { kind: 'skill-catalog', form: 'catalog', entries: [] } as never,
      }), { surfaceOp: 'append' })
      const sgInstructions = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'StrataGate citation instructions. '.repeat(400) }],
        source: dshMessageSource('instructions'),
      }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: 'Sure, the build passes.' }], source: { provider: 'test', model: 'test' } }),
      }, { surfaceOp: 'append' })
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({
        user: 'Hi, quick question about the build.',
        assistant: 'Sure, the build passes.',
        threadId: String(session.id),
        createdAt: new Date(end.time).toISOString(),
        userMessageId: `dsh:${String(session.id)}:turn:1:user`,
      })
      const namespace = plugin.namespaceFor(session)
      const internals = plugin as unknown as SurfaceInternals
      internals.spaces.set(namespace, Promise.resolve(memory))
      internals.knownSessions.set(String(session.id), new WeakRef(session))

      // Confirm raw surface volume far exceeds the 4096 single-block ceiling.
      const totalSurfaceTokens = session.deriveMessages().reduce((sum, message) => sum + estimateTokens(JSON.stringify(message)), 0)
      expect(totalSurfaceTokens).toBeGreaterThan(10_000)

      internals.markSurfaceDirty(session, memory)
      await internals.runSurfaceMaintenance(session)
      await plugin.buildAutoContext(session)

      expect(errors).toEqual([])
      expect(memory.listBlocks()[0]!.surfaceCurrentLevel).toBe(5)
      expect(session.surface.nodes).toContain(instructions.seq)
      expect(session.surface.nodes).toContain(skills.seq)
      expect(session.surface.nodes).toContain(sgInstructions.seq)
    } finally { await plugin.close() }
  })

  it('preserves leading and trailing agent-instructions, skill-catalog, and StrataGate instructions outside the replaced range', async () => {
    const errors: unknown[] = []
    const flush = vi.fn(async (_session: Session) => {})
    const plugin = surfaceRuntime(':memory:', flush, error => errors.push(error))
    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'Edge preservation', l0Tags: [], l1Summary: 'Short summary', l2Keypoints: [], shouldExtract: false }),
    })
    const session = Session.create('host-edge-preservation' as never)
    try {
      const sys = session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('System prompt') }, { surfaceOp: 'append' })
      session.append('turn/start', { turn: 1 })
      const leadInstructions = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Leading agent instructions' }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }), { surfaceOp: 'append' })
      const leadSkills = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Leading skill catalog' }],
        source: { kind: 'skill-catalog', form: 'catalog', entries: [] } as never,
      }), { surfaceOp: 'append' })
      const user = 'Historical request details. '.repeat(80)
      const assistant = 'Historical assistant answer. '.repeat(80)
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: assistant }], source: { provider: 'test', model: 'test' } }),
      }, { surfaceOp: 'append' })
      const trailSkills = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Trailing skill catalog' }],
        source: { kind: 'skill-catalog', form: 'catalog', entries: [] } as never,
      }), { surfaceOp: 'append' })
      const trailSgInstructions = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Trailing StrataGate instructions' }],
        source: dshMessageSource('instructions'),
      }), { surfaceOp: 'append' })
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({
        user, assistant, threadId: String(session.id), createdAt: new Date(end.time).toISOString(),
        userMessageId: `dsh:${String(session.id)}:turn:1:user`,
      })
      const namespace = plugin.namespaceFor(session)
      const internals = plugin as unknown as SurfaceInternals
      internals.spaces.set(namespace, Promise.resolve(memory))
      internals.knownSessions.set(String(session.id), new WeakRef(session))
      const block = memory.listBlocks()[0]!

      expect(await plugin.adminExpandBlock(namespace, block.id, 3)).toMatchObject({ level: 3, surfaceLevel: 3, surfaceSync: { status: 'applied' } })
      expect(session.surface.nodes).toContain(sys.seq)
      expect(session.surface.nodes).toContain(leadInstructions.seq)
      expect(session.surface.nodes).toContain(leadSkills.seq)
      expect(session.surface.nodes).toContain(trailSkills.seq)
      expect(session.surface.nodes).toContain(trailSgInstructions.seq)

      expect(await plugin.adminExpandBlock(namespace, block.id, 0)).toMatchObject({ level: 0, surfaceLevel: 0, surfaceSync: { status: 'applied' } })
      expect(session.surface.nodes).toContain(leadInstructions.seq)
      expect(session.surface.nodes).toContain(leadSkills.seq)
      expect(session.surface.nodes).toContain(trailSkills.seq)
      expect(session.surface.nodes).toContain(trailSgInstructions.seq)
      expect(errors).toEqual([])
    } finally { await plugin.close() }
  })

  it('keeps conversation-only compression comparison and checkpoint source tokens accurate when sandwiched instructions exist', async () => {
    const errors: unknown[] = []
    const flush = vi.fn(async (_session: Session) => {})
    const plugin = surfaceRuntime(':memory:', flush, error => errors.push(error))
    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'Tiny', l0Tags: [], l1Summary: 'A verbose summary that is longer than a tiny greeting exchange.', l2Keypoints: ['- point one', '- point two'], shouldExtract: false }),
    })
    const session = Session.create('host-compression-benefit' as never)
    try {
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('System prompt') }, { surfaceOp: 'append' })
      // Block 1: tiny 2-sentence conversation with huge sandwiched host instructions & StrataGate instructions.
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Ping?' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const instrSeq = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Massive project instructions. '.repeat(1200) }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }), { surfaceOp: 'append' }).seq
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Massive skill catalog. '.repeat(1200) }],
        source: { kind: 'skill-catalog', form: 'catalog', entries: [] } as never,
      }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'StrataGate guidance. '.repeat(200) }],
        source: dshMessageSource('instructions'),
      }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: 'Pong.' }], source: { provider: 'test', model: 'test' } }),
      }, { surfaceOp: 'append' })
      const end1 = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({
        user: 'Ping?', assistant: 'Pong.', threadId: String(session.id), createdAt: new Date(end1.time).toISOString(),
        userMessageId: `dsh:${String(session.id)}:turn:1:user`,
      })

      // Block 2: medium conversation (~1000 tokens) with sandwiched instructions + StrataGate instructions + tail marker,
      // which DOES benefit from compressing once decayed.
      session.append('turn/start', { turn: 2 })
      const medUser = 'Medium historical user turn discussing implementation details. '.repeat(60)
      const medAssistant = 'Medium historical assistant answer with structured reasoning. '.repeat(60)
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: medUser }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Sandwiched project instructions. '.repeat(1000) }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Sandwiched StrataGate instructions.' }],
        source: dshMessageSource('instructions'),
      }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        turn: 2, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: medAssistant }], source: { provider: 'test', model: 'test' } }),
      }, { surfaceOp: 'append' })
      const end2 = session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await memory.appendTurn({
        user: medUser, assistant: medAssistant, threadId: String(session.id), createdAt: new Date(end2.time).toISOString(),
        userMessageId: `dsh:${String(session.id)}:turn:2:user`,
      })
      const block2 = memory.listBlocks()[1]!
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `[StrataGate historical conversation block]\nThe preceding turns ${block2.startTurn}-${block2.endTurn} are sealed as a historical conversation block.\nBlock: ${block2.id} | Turns: ${block2.startTurn}-${block2.endTurn}\nLevel: L5` }],
        source: dshMessageSource('notice'),
      }), { surfaceOp: 'append' })

      // Add later blocks so Block 1 & Block 2 naturally decay toward L0/L1.
      for (const turn of [3, 4, 5, 6, 7, 8, 9]) {
        await new Promise((resolve) => setTimeout(resolve, 2))
        session.append('turn/start', { turn })
        const u = `Later turn ${turn} user.`
        const a = `Later turn ${turn} assistant.`
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: u }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        session.append('assistant/message', {
          turn, step: 1, stream: [],
          message: createAssistantMessage({ content: [{ type: 'text', text: a }], source: { provider: 'test', model: 'test' } }),
        }, { surfaceOp: 'append' })
        const end = session.append('turn/end', { turn, reason: { kind: 'completed' } })
        await memory.appendTurn({
          user: u, assistant: a, threadId: String(session.id), createdAt: new Date(end.time).toISOString(),
          userMessageId: `dsh:${String(session.id)}:turn:${turn}:user`,
        })
      }

      const namespace = plugin.namespaceFor(session)
      const internals = plugin as unknown as SurfaceInternals
      internals.spaces.set(namespace, Promise.resolve(memory))
      internals.knownSessions.set(String(session.id), new WeakRef(session))

      internals.markSurfaceDirty(session, memory)
      await internals.runSurfaceMaintenance(session)
      expect(errors).toEqual([])

      const blocks = memory.listBlocks()
      // Block 1's pure conversation ("Ping?" / "Pong.") is smaller than a checkpoint wrapper,
      // so excluding host instructions prevents bloating it into a larger checkpoint.
      expect(blocks[0]!.surfaceCurrentLevel).toBe(5)
      expect(session.surface.nodes).toContain(instrSeq)

      // Block 2's pure conversation (~1000 tokens) genuinely compresses, and subsequent decay
      // continues cleanly even though StrataGate form='instructions' and tail-marker were shadowed.
      expect(blocks[1]!.surfaceCurrentLevel).toBeLessThan(5)
      const beforeFurtherDecay = blocks[1]!.surfaceCurrentLevel!
      for (const turn of [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) {
        await new Promise((resolve) => setTimeout(resolve, 2))
        session.append('turn/start', { turn })
        const u = `Extra turn ${turn} user.`
        const a = `Extra turn ${turn} assistant.`
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: u }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        session.append('assistant/message', {
          turn, step: 1, stream: [],
          message: createAssistantMessage({ content: [{ type: 'text', text: a }], source: { provider: 'test', model: 'test' } }),
        }, { surfaceOp: 'append' })
        const end = session.append('turn/end', { turn, reason: { kind: 'completed' } })
        await memory.appendTurn({
          user: u, assistant: a, threadId: String(session.id), createdAt: new Date(end.time).toISOString(),
          userMessageId: `dsh:${String(session.id)}:turn:${turn}:user`,
        })
      }
      internals.markSurfaceDirty(session, memory)
      await internals.runSurfaceMaintenance(session)
      expect(memory.listBlocks()[1]!.surfaceCurrentLevel).toBeLessThanOrEqual(beforeFurtherDecay)
      expect(memory.listBlocks()[1]!.surfaceCurrentLevel).toBe(0)
    } finally { await plugin.close() }
  })

  it('still compresses oversized conversation and tool results while counting host instructions toward full context capacity', async () => {
    const oversizedTools = await rawFixture({ toolResult: 'Oversized tool result payload. '.repeat(900) })
    try {
      oversizedTools.mark()
      await oversizedTools.run()
      expect(oversizedTools.errors).toEqual([])
      expect(oversizedTools.memory.listBlocks()[0]!.surfaceCurrentLevel).toBeLessThan(5)
    } finally { await oversizedTools.dispose() }

    const f = await rawFixture({ turns: 1 })
    try {
      f.session.append('turn/start', { turn: 2 })
      const hugeInstructions = 'Persistent global/project instructions. '.repeat(1200)
      f.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: hugeInstructions }],
        source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } as never,
      }), { surfaceOp: 'append' })
      f.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      // First shrink Block 1 to L0.
      expect(await f.plugin.adminExpandBlock(f.namespace, f.block.id, 0)).toMatchObject({ surfaceSync: { status: 'applied' } })
      // Set contextWindow larger than L5 alone, but smaller than L5 + persistent agent-instructions.
      const l5Tokens = estimateTokens(JSON.stringify(createUserMessage({
        content: [{ type: 'text', text: renderBlock(f.block, 5) }], source: dshMessageSource('snapshot'),
      })))
      f.session.append('request/context', { provider: 'test', model: 'test', contextWindow: l5Tokens + 500 })
      await expect(f.plugin.adminExpandBlock(f.namespace, f.block.id, 5)).rejects.toThrow('预计放不下')
    } finally { await f.dispose() }
  })
})
