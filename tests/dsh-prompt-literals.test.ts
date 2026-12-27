import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import LlmRuntime, { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderContextSections, renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import { dailyDate } from '../src/daily-notes.js'
import { hostSupportsSectionInterpolateFalse } from '../src/prompt-context-literal.js'
import { estimateTokens, StrataGateRuntime } from '../src/runtime.js'

describe('literal memory in a real DSH agent loop', () => {
  it('preserves daily notes and profile through prompt rendering and a model request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-prompt-literal-'))
    const ctx = new Context()
    const requests: GenerateOptions[] = []
    const diagnostic = vi.spyOn(StrataGateRuntime.prototype, 'trackDiagnosticSession')
    const original = "docker inspect -f '{{range .Mounts}}{{.Source}}{{end}}' && echo '{{foo}}' '{{host_var}}'"
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjections)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SystemPrompt, {})
      ctx.systemPrompt.variable('host_var', () => 'HOST_EXPANDED')
      ctx.systemPrompt.context({ name: 'other:plugin', order: 10, text: 'peer={{host_var}}' })
      await ctx.plugin(ToolRuntime, { mode: 'native' })
      await ctx.plugin(AgentDefaultModel, { provider: 'test', model: 'test' })
      ctx.llm.registerAdapter(['test'], new class extends LlmAdapter {
        async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
          requests.push(request)
          yield { type: 'text-delta', index: 0, text: 'done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }())
      await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 })
      await ctx.plugin(plugin, { database: join(root, 'memory.db'), namespaceMode: 'global', dailyNotesEnabled: true, dailyNotesTimeZone: 'Asia/Shanghai' })
      const agent = await ctx.agentLoop.create('prompt-literals' as never, { provider: 'test', model: 'test' })
      const execute = (name: string, args: object) => ctx.tools.get(name)!.execute(args as never, { agent, callId: name } as never)
      const date = dailyDate(new Date(), 'Asia/Shanghai')
      await execute('memory_daily', { action: 'write', date, title: 'literal', content: original })
      await execute('memory_write', { action: 'profile', user_authorized: true, field: 'standingInstructions', value: '{{foo}} {{host_var}}' })
      const noSession = await ctx.systemPrompt.assemble({} as never)
      const profile = noSession.sections.find(item => item.name === 'stratagate:persistent-profile')!
      if (hostSupportsSectionInterpolateFalse()) {
        expect((profile as { interpolate?: boolean }).interpolate).toBe(false)
        expect(profile.text).toContain('{{foo}} {{host_var}}')
      } else {
        expect(profile.text).toMatch(/^\{\{stratagate_literal_context_\d+\}\}$/)
        expect(profile).not.toHaveProperty('interpolate')
      }
      expect(renderPrompt(noSession)).toContain('{{foo}} {{host_var}}')
      expect(renderContextSnapshot(noSession)).toContain('peer=HOST_EXPANDED')
      const assembly = await ctx.systemPrompt.assemble({ agent })
      const additions = assembly.sections.filter(item => item.name.startsWith('stratagate:'))
      expect(additions.length).toBeGreaterThan(0)
      expect(additions.map(item => [item.name, (item as { order?: number }).order])).toEqual(expect.arrayContaining([['stratagate:persistent-profile', 20000], ['stratagate:daily-notes', 20002]]))
      const daily = assembly.sections.find(item => item.name === 'stratagate:daily-notes')!
      if (hostSupportsSectionInterpolateFalse()) {
        expect((daily as { interpolate?: boolean }).interpolate).toBe(false)
      } else {
        expect(daily).not.toHaveProperty('interpolate')
      }
      expect(renderPrompt(assembly)).toContain(original)
      expect(renderContextSnapshot(assembly)).toContain('peer=HOST_EXPANDED')
      expect(renderContextSnapshot(assembly)).not.toContain(original)
      const rawContexts = assembly.contexts.filter(({ name }) => name.startsWith('stratagate:')).map(item => {
        const match = /^\{\{(stratagate_literal_context_\d+)\}\}$/.exec(item.text)
        const text = match ? assembly.variables[match[1]!]! : item.text
        return { name: item.name, text }
      })
      const tools = ctx.tools.schemas(agent).filter(({ name }) => name.startsWith('memory_') || name === 'feedback_prepare' || name === 'stratagate_diagnostics')
      const rawSections = assembly.sections.filter(({ name }) => name.startsWith('tool:stratagate-') || name.startsWith('stratagate:')).map(item => {
        const match = /^\{\{(stratagate_literal_context_\d+)\}\}$/.exec(item.text)
        const text = match ? assembly.variables[match[1]!]! : item.text
        return { ...item, text }
      })
      const expected = estimateTokens(JSON.stringify({ sections: [...assembly.sections.filter(({ name }) => name.startsWith('tool:stratagate-')), ...rawSections.filter(({ name }) => name.startsWith('stratagate:')).map(({ name, text }) => ({ name, text }))], contexts: rawContexts, tools }))
      expect(diagnostic.mock.calls.some(([id, , tokens]) => id === String(agent.session.id) && tokens === expected)).toBe(true)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0]!.system ?? requests[0]!.messages)).toContain(original)
      expect(JSON.stringify(requests[0]!.messages.filter(m => m.role !== 'system'))).not.toContain(original)
      expect(JSON.stringify(requests[0]!.messages)).not.toContain('{{stratagate_literal_context_')
      expect(JSON.stringify(await execute('memory_daily', { action: 'read', date }))).toContain(original)
      expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      diagnostic.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
})
