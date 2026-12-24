import { describe, expect, it, vi } from 'vitest'
import { DshDreamingSessions } from '../src/dreaming-session.js'

function setup(modern: boolean) {
  const hooks = new Map<string, (...args: any[]) => any>()
  const scoped = { on: (name: string, fn: (...args: any[]) => any) => hooks.set(name, fn),
    tools: { restrict: vi.fn(), guard: vi.fn(), register: vi.fn() } }
  const ctx = { on: vi.fn(), tools: { get: vi.fn() } }
  const runtime = { bindDreamingSession: vi.fn(), unbindDreamingSession: vi.fn(), trackDiagnosticSession: vi.fn(), isWorkspaceNamespace: () => false, renderProfileContext: () => '' }
  let route = { provider: 'p', model: 'one' }
  const select = vi.fn()
  const agent = { id: 'dream', ctx: scoped, session: { header: {} }, whenIdle: vi.fn(), ...(modern ? { model: { select } } : {}) }
  const host = new DshDreamingSessions(ctx as never, runtime as never, () => route)
  const binding = { agent, namespace: 'n', id: 'd', scope: 'directory', finalStep: false }
  ;(host as any).install(scoped, binding)
  ;(host as any).bindings.set('dream', binding)
  return { hooks, select, host, setRoute: (value: typeof route) => { route = value } }
}

describe('Dreaming model selection compatibility', () => {
  it('selects before preparation, refreshes the next step and leaves request routing to DSH', async () => {
    const { hooks, select, host, setRoute } = setup(true)
    expect(select).toHaveBeenCalledWith({ provider: 'p', model: 'one' })
    expect(hooks.has('agent/request')).toBe(false)
    setRoute({ provider: 'p', model: 'two' })
    host.refreshModelSelection()
    expect(select).toHaveBeenLastCalledWith({ provider: 'p', model: 'two' })
    const assembled = await hooks.get('system-prompt/assemble')!({}, { modelSelection: { provider: 'p', model: 'one' } }, async () => ({ variables: {}, tools: [] }))
    expect(assembled.variables.model).toBe('one')
  })

  it('uses the assembled route and clears inherited effort on old hosts', async () => {
    const { hooks, setRoute } = setup(false)
    await hooks.get('system-prompt/assemble')!({}, {}, async () => ({ variables: {}, tools: [] }))
    setRoute({ provider: 'p', model: 'two' })
    const request = await hooks.get('agent/request')!({}, async () => ({ provider: 'old', model: 'old', reasoningEffort: 'max', maxTokens: 123 }))
    expect(request).toEqual({ provider: 'p', model: 'one', maxTokens: 123 })
  })
})
