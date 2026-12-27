import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import LlmRuntime, { LlmAdapter, createAssistantMessage, createSystemMessage, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { emptyProfile, StrataGate } from '@diqier/stratagate'
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import { dshMessageSource, dshReplaceSurfaceOp } from '../src/dsh-compatibility.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { isMemoryUpdate, MemoryPromptUpdates } from '../src/memory-prompt-updates.js'
import { surfaceRuntime, type SurfaceInternals } from './fixtures/surface-maintenance.js'

const directory = '[StrataGate 记忆目录]\n仅供导航\n- topic-project：发布准备\n  - 交接'
const more = `${directory}\n  - 核对`
const baseline = { scope: 'project', profile: emptyProfile(), profileText: '', directory, daily: 'work notes' }
const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

describe('incremental memory updates', () => {
  it('retains a single baseline across directory and profile changes in a native agent loop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sg-updates-'))
    const ctx = new Context()
    const requests: GenerateOptions[] = []
    const navigation = vi.spyOn(StrataGateRuntime.prototype, 'buildMemoryDirectory').mockResolvedValue(directory)
    const notes = vi.spyOn(StrataGateRuntime.prototype, 'buildDailyContext').mockResolvedValue('[StrataGate daily notes]\n固定笔记')
    const recall = vi.spyOn(StrataGateRuntime.prototype, 'buildAutoContext').mockResolvedValue('召回内容')
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjections)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime, { mode: 'native' })
      await ctx.plugin(AgentDefaultModel, { provider: 'test', model: 'test' })
      ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
        override async resolveModel(provider: string, model: string) {
          return { ...await super.resolveModel(provider, model), systemPromptUpdate: 'in-history' as const }
        }
        async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
          requests.push(request)
          yield { type: 'text-delta', index: 0, text: 'done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }())
      await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
      await ctx.plugin(plugin, { database: join(root, 'memory.db'), blockTurnSize: 12, dailyNotesEnabled: true })
      const agent = await ctx.agentLoop.create('memory-updates' as never, { provider: 'test', model: 'test' })
      const send = async (turn: number) => {
        agent.followup(user(`question ${turn}`))
        await agent.whenIdle()
        expect(requests).toHaveLength(turn)
        const messages = requests.at(-1)!.messages
        const text = messages.flatMap(message => message.content.map(part => part.type === 'text' ? part.text : '')).join('\n')
        expect(text.match(/固定笔记/g)).toHaveLength(1)
        expect(text).toContain(`question ${turn}`)
        return { text, messages }
      }
      const setProfile = (value: string) => ctx.tools.get('memory_write')!.execute(
        { action: 'profile', user_authorized: true, field: 'responsePreferences', value } as never, { agent, callId: 'set-profile' } as never)
      await setProfile('中文简洁')
      const first = await send(1)
      expect(first.text).toContain('中文简洁')
      expect(first.text).toContain(directory)
      navigation.mockResolvedValue(more)
      recall.mockResolvedValue('本轮召回')
      expect(renderPrompt(await ctx.systemPrompt.assemble({ agent }))).toContain(more)
      const second = await send(2)
      expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages)
      expect(second.text).toContain('topic-project 末尾新增小节\n  - 核对')
      expect(second.text.indexOf('本轮召回')).toBeLessThan(second.text.indexOf('末尾新增小节'))
      await setProfile('短答 {{literal}}')
      const third = await send(3)
      expect(third.text).toContain('短答 {{literal}}')
      expect(third.text.match(/末尾新增小节/g)).toHaveLength(1)
      const unchanged = await send(4)
      expect(unchanged.text.match(/StrataGate 记忆更新/g)).toHaveLength(2)
      expect(unchanged.messages.filter(message => message.role === 'system')).toHaveLength(1)
      await setProfile('')
      const cleared = await send(5)
      expect(cleared.text).not.toContain('短答')
      expect(cleared.text).not.toContain('中文简洁')
      expect(cleared.text).toContain(more)
      expect(cleared.text).not.toContain('末尾新增小节')
      expect(cleared.text).toContain('question 2')
    } finally {
      await ctx.fiber.dispose()
      navigation.mockRestore()
      notes.mockRestore()
      recall.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps visible updates across unrelated rewrites and rebases when compression consumes an update', () => {
    const session = Session.create('delta-rewrite' as never)
    const updates = new MemoryPromptUpdates()
    const signal = new AbortController().signal
    const next = { ...baseline, directory: more }
    updates.prepare(session, signal, baseline)
    updates.admit(session, signal)
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('base') }, { surfaceOp: 'append' })
    const history = session.append('user/message', user('old'), { surfaceOp: 'append' })
    updates.prepare(session, signal, next)
    const update = session.append('user/message', updates.admit(session, signal)!.message!, { surfaceOp: 'append' })
    const replace = (seq: typeof update.seq) => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'checkpoint' }], source: dshMessageSource('snapshot'),
    }), { surfaceOp: dshReplaceSurfaceOp(seq, seq), sourceEventSeqs: [seq] })
    replace(history.seq)
    expect(updates.prepare(session, signal, next)).toEqual(baseline)
    expect(updates.admit(session, signal)).toBeUndefined()
    replace(update.seq)
    expect(updates.prepare(session, signal, next)).toEqual(next)
    expect(updates.admit(session, signal)?.reset).toBe(true)
  })

  it.each([false, true])('allows a sealed turn to compress with a memory update (retired=%s)', async retired => {
    const session = Session.create('delta-block' as never)
    const runtime = surfaceRuntime(':memory:')
    const memory = StrataGate.inMemory({ blockTurnSize: 1, summarizer: async () => ({
      l0Title: 'Saved', l0Tags: [], l1Summary: 'Saved summary', l2Keypoints: [], shouldExtract: false,
    }) })
    const internals = runtime as unknown as SurfaceInternals
    const namespace = runtime.namespaceFor(session)
    internals.spaces.set(namespace, Promise.resolve(memory))
    internals.knownSessions.set(String(session.id), new WeakRef(session))
    try {
      const question = 'History. '.repeat(150)
      const answer = 'Answer. '.repeat(150)
      session.append('turn/start', { turn: 1 })
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('base') }, { surfaceOp: 'append' })
      session.append('user/message', user(question), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        source: dshMessageSource('recall'), content: [{ type: 'text', text: '[StrataGate 记忆更新]\n旧内容' }],
      }), { surfaceOp: 'append' })
      session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: answer }],
      }) }, { surfaceOp: 'append' })
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({ user: question, assistant: answer, threadId: String(session.id), userMessageId: `dsh:${String(session.id)}:turn:1:user`, createdAt: new Date(end.time).toISOString() })
      const block = memory.listBlocks()[0]!
      session.append('turn/start', { turn: 2 })
      if (retired) {
        const updates = new MemoryPromptUpdates()
        const signal = new AbortController().signal
        updates.prepare(session, signal, baseline)
        updates.admit(session, signal)
        expect(JSON.stringify(session.deriveMessages())).not.toContain('旧内容')
      }
      session.append('user/message', user('Current question'), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      expect(await runtime.adminExpandBlock(namespace, block.id, 0)).toMatchObject({ surfaceSync: { status: 'applied' } })
      const text = JSON.stringify(session.deriveMessages())
      expect(text).toContain('Current question')
      expect(text).toContain(`Block: ${block.id} |`)
      expect(text).not.toContain('记忆更新')
      expect(memory.listBlocks()[0]!.l5Raw).toEqual(block.l5Raw)
    } finally { await runtime.close() }
  })

  it('preserves current messages when legacy turn timestamps collide', async () => {
    const session = Session.create('delta-legacy-collision' as never)
    const runtime = surfaceRuntime(':memory:')
    const memory = StrataGate.inMemory({ blockTurnSize: 1, summarizer: async () => ({
      l0Title: 'Saved', l0Tags: [], l1Summary: 'Saved summary', l2Keypoints: [], shouldExtract: false,
    }) })
    const internals = runtime as unknown as SurfaceInternals
    const namespace = runtime.namespaceFor(session)
    internals.spaces.set(namespace, Promise.resolve(memory))
    internals.knownSessions.set(String(session.id), new WeakRef(session))
    try {
      const question = 'History. '.repeat(150)
      const answer = 'Answer. '.repeat(150)
      session.append('turn/start', { turn: 1 })
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('base') }, { surfaceOp: 'append' })
      session.append('user/message', user(question), { surfaceOp: 'append' })
      session.append('user/message', createUserMessage({
        source: dshMessageSource('recall'), content: [{ type: 'text', text: '[StrataGate 记忆更新]\n旧内容' }],
      }), { surfaceOp: 'append' })
      session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: answer }],
      }) }, { surfaceOp: 'append' })
      const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await memory.appendTurn({ user: question, assistant: answer, threadId: String(session.id), createdAt: new Date(end.time).toISOString() })
      const block = memory.listBlocks()[0]!
      const now = vi.spyOn(Date, 'now').mockReturnValue(end.time)
      try {
        session.append('turn/start', { turn: 2 })
        session.append('user/message', user('Current question'), { surfaceOp: 'append' })
        session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      } finally { now.mockRestore() }
      expect(session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.time)).toEqual([end.time, end.time])
      await expect(runtime.adminExpandBlock(namespace, block.id, 0)).rejects.toThrow('无法在这里切换层级')
      const text = JSON.stringify(session.deriveMessages())
      expect(text).toContain('Current question')
      expect(text).toContain(question)
    } finally { await runtime.close() }
  })

  it('handles inserted, reordered and removed topics without repeating unchanged chapters', () => {
    const session = Session.create('delta-topics' as never)
    const updates = new MemoryPromptUpdates()
    const signal = new AbortController().signal
    const send = (directory: string) => {
      const prepared = updates.prepare(session, signal, { ...baseline, directory })
      const change = updates.admit(session, signal)
      if (change?.message) session.append('user/message', change.message, { surfaceOp: 'append' })
      return { prepared, change, text: JSON.stringify(change?.message?.content) }
    }
    send(directory)
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('base') }, { surfaceOp: 'append' })
    const inserted = send(directory.replace('- topic-project', '- topic-new：新增\n- topic-project'))
    expect(inserted.text).toContain('第 1 项新增主题')
    expect(inserted.text).not.toContain('发布准备')
    expect(send(`${directory}\n- topic-new：新增`).text).toContain('当前主题顺序 topic-project、topic-new')
    expect(send(directory).change?.reset).toBe(true)
    expect(JSON.stringify(session.deriveMessages())).not.toContain('topic-new')
  })

  it('retries a cancelled or uncommitted update, then rebuilds after loss of the session state', () => {
    const session = Session.create('delta-retry' as never)
    const updates = new MemoryPromptUpdates()
    const controller = new AbortController()
    const next = { ...baseline, directory: more }
    updates.prepare(session, controller.signal, baseline)
    updates.admit(session, controller.signal)
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('base') }, { surfaceOp: 'append' })
    updates.prepare(session, controller.signal, next)
    controller.abort()
    expect(updates.admit(session, controller.signal)).toBeUndefined()
    const signal = new AbortController().signal
    const propose = () => {
      expect(updates.prepare(session, signal, next)).toEqual(baseline)
      return updates.admit(session, signal)?.message
    }
    expect(propose()).toBeDefined()
    const message = propose()!
    const event = session.append('user/message', message, { surfaceOp: 'append' })
    expect(isMemoryUpdate(event)).toBe(true)
    expect(propose()).toBeUndefined()
    const replay = Session.create(session.id, session.snapshotEvents(), session.header)
    expect(updates.prepare(replay, signal, next)).toEqual(next)
    expect(updates.admit(replay, signal)?.reset).toBe(true)
    expect(JSON.stringify(replay.deriveMessages())).not.toContain('末尾新增小节')
    const copy = session.append('user/message', user('[StrataGate 记忆更新]\n用户原话'), { surfaceOp: 'append' })
    expect(isMemoryUpdate(copy)).toBe(false)
    expect(updates.prepare(session, signal, { ...baseline, scope: 'another' }).scope).toBe('another')
    updates.admit(session, signal)
    expect(JSON.stringify(session.deriveMessages())).toContain('用户原话')
  })
})
