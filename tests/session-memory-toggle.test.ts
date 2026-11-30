import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { Config, resolveConfig } from '../src/config.js'
import { memoryProtocol } from '../src/index.js'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { handleAdminRequest, type WebResponse } from '../src/web.js'

function createModels() {
  const summarizer = vi.fn(async (messages: Array<{ content: string }>) => ({
    l0Title: messages[0]?.content.slice(0, 24) || 'block',
    l0Tags: ['test'],
    l1Summary: messages.map((m) => m.content).join(' '),
    l2Keypoints: [messages[0]?.content || 'point'],
    shouldExtract: true,
  }))
  const extractor = vi.fn(async ({ target }: { target: { id: string; l5Raw: Array<{ id: string; content: string }> } }) => ({
    shouldExtract: true,
    reason: 'durable fact',
    events: [{
      title: `Event from ${target.id}`,
      summary: target.l5Raw[0]?.content || 'summary',
      sourceBlockId: target.id,
      sourceMessageIds: [target.l5Raw[0]!.id],
    }],
  }))
  const bridge = {
    run: async <T>(_session: Session, operation: () => Promise<T>): Promise<T> => operation(),
    runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
    isReady: () => true,
    onAdaptersUpdated: () => () => {},
    summarizer,
    extractor,
    projector: async () => ({ reason: 'none', changes: [] }),
    graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
  } as unknown as DshModelBridge
  return { bridge, summarizer, extractor }
}

async function ingestLiveTurn(runtime: StrataGateRuntime, session: Session, turn: number, userText: string, assistantText = `reply ${turn}`) {
  const append = session.append.bind(session) as (...args: unknown[]) => SessionEvent
  const events: SessionEvent[] = [
    append('turn/start', { turn }),
    append('step/start', { turn, step: 1 }),
    append('user/message', createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
    append('assistant/message', {
      turn,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: assistantText }],
        source: { provider: 'test', model: 'test' },
      }),
    }, { surfaceOp: 'append' }),
    append('step/end', { turn, step: 1 }),
    append('turn/end', { turn, reason: { kind: 'completed' } }),
  ]
  for (const event of events) runtime.acceptEvent(session, event)
  await runtime.flush()
}

async function adminGet(runtime: StrataGateRuntime, url: string): Promise<{ status: number; body: any; headers: Record<string, string> }> {
  const headers: Record<string, string> = {}
  let text = ''
  const response: WebResponse = {
    statusCode: 0,
    setHeader: (name, value) => { headers[name] = value },
    end: (body) => { text = body },
  }
  await handleAdminRequest(runtime, { method: 'GET', url }, response)
  return { status: response.statusCode, body: text ? JSON.parse(text) : null, headers }
}

describe('sessionMemoryEnabled end-to-end toggle', () => {
  it('exposes sessionMemoryEnabled as volatile boolean defaulting to true', () => {
    expect(resolveConfig({ database: './memory.db' }).sessionMemoryEnabled).toBe(true)
    expect(resolveConfig({ database: './memory.db', sessionMemoryEnabled: false }).sessionMemoryEnabled).toBe(false)
    expect(Config.dict?.sessionMemoryEnabled?.meta.volatile).toBe(true)
  })

  it('switches memoryProtocol wording when Session Memory compression is disabled', () => {
    const enabledText = memoryProtocol(true, 3, true, true)
    const disabledText = memoryProtocol(true, 3, true, false)
    expect(enabledText).toContain('memory_expand_block')
    expect(disabledText).toContain('Session Memory compression is disabled')
    expect(disabledText).toContain('manages conversation context natively')
  })

  it('skips summarizer and host surface replacement when disabled, while extracting Events every 6 turns and exposing clean Web/Overview payloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-dsh-session-toggle-'))
    const database = join(dir, 'memory.db')
    const { bridge, summarizer, extractor } = createModels()
    const runtime = new StrataGateRuntime(
      resolveConfig({
        database,
        blockTurnSize: 6,
        sessionMemoryEnabled: false,
        dailyNotesEnabled: false,
      }),
      bridge,
    )
    const session = Session.create('sess-off' as never, [], { id: 'sess-off' as never, version: 4, createdAt: 0, cwd: dir, isSeeded: false })

    try {
      for (let turn = 1; turn <= 6; turn += 1) {
        await ingestLiveTurn(runtime, session, turn, `user preference #${turn}: use pnpm`)
      }

      // Zero summarizer calls, 1 Event extraction after 6 turns
      await vi.waitFor(() => {
        expect(extractor).toHaveBeenCalledTimes(1)
      })
      expect(summarizer).not.toHaveBeenCalled()

      // Host session surface untouched — no StrataGate compressed block checkpoints injected
      const derivedText = JSON.stringify(session.deriveMessages())
      expect(derivedText).not.toContain('[StrataGate historical conversation block]')
      expect(derivedText).toContain('user preference #1: use pnpm')
      expect(derivedText).toContain('user preference #6: use pnpm')

      const ns = runtime.namespaceFor(session)
      // Overview & Web API reflect disabled state and hide archive blocks from session list
      const overviewRes = await adminGet(runtime, `/api/stratagate/overview?namespace=${encodeURIComponent(ns)}`)
      expect(overviewRes.status).toBe(200)
      expect(overviewRes.body.sessionMemoryEnabled).toBe(false)
      const nsEntry = overviewRes.body.namespaces.find((item: { namespace: string }) => item.namespace === ns)
      expect(nsEntry?.blocks).toBe(0)
      expect(nsEntry?.events).toBe(1)

      const blocksRes = await adminGet(runtime, `/api/stratagate/memories?namespace=${encodeURIComponent(ns)}&kind=blocks`)
      expect(blocksRes.status).toBe(200)
      expect(blocksRes.body.sessionMemoryEnabled).toBe(false)
      expect(blocksRes.body.items).toEqual([])
      expect(blocksRes.body.total).toBe(0)

      // Event provenance source still resolves the archive block with summarySkipped: true
      const eventsRes = await adminGet(runtime, `/api/stratagate/memories?namespace=${encodeURIComponent(ns)}&kind=events`)
      const eventId = eventsRes.body.items[0].id as string
      const sourcesRes = await adminGet(runtime, `/api/stratagate/sources?namespace=${encodeURIComponent(ns)}&eventId=${encodeURIComponent(eventId)}`)
      expect(sourcesRes.status).toBe(200)
      expect(sourcesRes.body.blocks).toHaveLength(1)
      expect(sourcesRes.body.blocks[0].summarySkipped).toBe(true)
      expect(sourcesRes.body.messages).toHaveLength(1)

      // Dashboard ETag changes when live toggle flips
      const dashOff = await adminGet(runtime, `/api/stratagate/dashboard?namespace=${encodeURIComponent(ns)}`)
      runtime.applyLiveSessionMemory(true)
      const dashOn = await adminGet(runtime, `/api/stratagate/dashboard?namespace=${encodeURIComponent(ns)}`)
      expect(dashOff.headers.ETag).not.toBe(dashOn.headers.ETag)
    } finally {
      await runtime.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves historical compressed blocks as read-only when turned off and never retroactively compresses OFF-period turns on re-enable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-dsh-session-toggle-live-'))
    const database = join(dir, 'memory.db')
    const { bridge, summarizer, extractor } = createModels()
    const runtime = new StrataGateRuntime(
      resolveConfig({
        database,
        blockTurnSize: 2,
        sessionMemoryEnabled: true,
        dailyNotesEnabled: false,
      }),
      bridge,
    )
    const session = Session.create('sess-live' as never, [], { id: 'sess-live' as never, version: 4, createdAt: 0, cwd: dir, isSeeded: false })

    try {
      // Phase 1: ON -> 2 turns seal & compress Block 1
      await ingestLiveTurn(runtime, session, 1, 'phase1 turn 1')
      await ingestLiveTurn(runtime, session, 2, 'phase1 turn 2')

      await vi.waitFor(() => {
        expect(summarizer).toHaveBeenCalledTimes(1)
        expect(extractor).toHaveBeenCalledTimes(1)
      })
      const ns = runtime.namespaceFor(session)
      const blocksOn = await adminGet(runtime, `/api/stratagate/memories?namespace=${encodeURIComponent(ns)}&kind=blocks`)
      expect(blocksOn.body.total).toBe(1)
      const block1Id = blocksOn.body.items[0].id as string

      // Phase 2: Turn OFF -> historical Block 1 remains viewable, cannot be applied to surface
      runtime.applyLiveSessionMemory(false)
      await expect(runtime.adminExpandBlock(ns, block1Id, 5)).rejects.toThrow('会话记忆已关闭')

      // 2 more turns while OFF -> no summarizer, Event extracted, no new surface replacement
      await ingestLiveTurn(runtime, session, 3, 'phase2 off turn 3')
      await ingestLiveTurn(runtime, session, 4, 'phase2 off turn 4')

      await vi.waitFor(() => {
        expect(extractor).toHaveBeenCalledTimes(2)
      })
      expect(summarizer).toHaveBeenCalledTimes(1)
      const blocksOff = await adminGet(runtime, `/api/stratagate/memories?namespace=${encodeURIComponent(ns)}&kind=blocks`)
      expect(blocksOff.body.total).toBe(1) // Only the historical compressed Block 1

      // Phase 3: Re-enable -> OFF-period block is NOT retroactively compressed; new Block 3 compresses
      runtime.applyLiveSessionMemory(true)
      await ingestLiveTurn(runtime, session, 5, 'phase3 on turn 5')
      await ingestLiveTurn(runtime, session, 6, 'phase3 on turn 6')

      await vi.waitFor(() => {
        expect(summarizer).toHaveBeenCalledTimes(2)
        expect(extractor).toHaveBeenCalledTimes(3)
      })
      const blocksReEnabled = await adminGet(runtime, `/api/stratagate/memories?namespace=${encodeURIComponent(ns)}&kind=blocks&limit=20`)
      expect(blocksReEnabled.body.total).toBe(2)
      expect(blocksReEnabled.body.items.map((b: { title: string }) => b.title)).toEqual(['phase1 turn 1', 'phase3 on turn 5'])
      // OFF-period archive block does not artificially age earlier compressed Block 1
      expect(blocksReEnabled.body.items[0].distanceFromLatest).toBe(1)
      expect(blocksReEnabled.body.items[1].distanceFromLatest).toBe(0)
    } finally {
      await runtime.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('wires Session Memory toggle controls, banners, and disabled states in the client bundle', () => {
    const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
    expect(source).toContain("'data-testid': 'stratagate-session-memory-setting'")
    expect(source).toContain("'data-testid': 'stratagate-session-memory-off'")
    expect(source).toContain("pluginSettingsScope.set('sessionMemoryEnabled', enabled)")
    expect(source).toContain('sessionMemoryEnabled === false')
    expect(source).toContain('会话记忆已关闭')
    expect(source).toContain('已关闭（跳过）')
    expect(source).toContain('不再压缩新对话，历史上下文交由宿主原生管理')
  })
})
