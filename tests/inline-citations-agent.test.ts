import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { StrataGate } from '@diqier/stratagate'
import { expect, it } from 'vitest'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { registerMemoryTools } from '../src/tools.js'

it('finishes a real agent turn without steering and silently records its cited memory', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  class Model extends LlmAdapter {
    requests = 0
    async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
      this.requests++
      if (this.requests === 1) yield { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'memory_search', argumentsDelta: JSON.stringify({ kind: 'events', query: 'SQLite' }) }
      else if (this.requests === 2) yield { type: 'text-delta', index: 0, text: '选择 SQLite。[M1]' }
      else throw new Error('Unexpected extra model request')
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const model = new Model()
  ctx.llm.registerAdapter(['test'], model)
  await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
  const models = { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge
  const runtime = new StrataGateRuntime({ database: ':memory:', namespaceMode: 'session', namespacePrefix: 'test', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
  registerMemoryTools(ctx, runtime)
  ctx.on('session/event', (session, event) => runtime.acceptEvent(session, event))
  const agent = await ctx.agentLoop.create('inline-citations' as never, { provider: 'test', model: 'test' })
  try {
    const memory = await (runtime as unknown as { space(session: typeof agent.session): Promise<StrataGate> }).space(agent.session)
    const block = (await memory.appendTurn({ user: 'Select SQLite.', assistant: 'SQLite selected.', threadId: 'old' })).sealedBlock!
    const event = await memory.addEvent({ title: 'SQLite decision', summary: 'SQLite selected.', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] })
    const before = event.weight.mentionCount
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Which database?' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await runtime.flush()
    expect(model.requests).toBe(2)
    expect(ctx.tools.schemas().some(tool => tool.name === 'memory_evidence')).toBe(false)
    expect(memory.listEvents().find(item => item.id === event.id)?.weight.mentionCount).toBe(before + 1)
    expect(memory.exportSnapshot().usageReceipts).toMatchObject([{ audit: { source: 'inline-cite' } }])
    expect(runtime.listTurnCitations(String(agent.session.id))).toMatchObject([{ adoptedCites: ['[M1]'] }])
  } finally { await ctx.fiber.dispose(); await runtime.close() }
})
