import { describe, expect, it, vi } from 'vitest'
import { DshDreamingSessions } from '../src/dreaming-session.js'

function fixture(archived: boolean, stored?: any) {
  const agents = { get: vi.fn(), create: vi.fn(), resume: vi.fn() }
  const sessions = { get: vi.fn(), flush: vi.fn() }
  const persistence = { stat: vi.fn().mockResolvedValue(stored) }
  const services: any = { agents, sessions, sessionPersistence: persistence, workspaceRegistry: { archivedSessionIds: archived ? ['old'] : [] } }
  const host = new DshDreamingSessions({ on: vi.fn(), get: (key: string) => services[key] } as any,
    { isWorkspaceNamespace: () => false } as any, () => ({ provider: 'p', model: 'm' }))
  const run: any = { id: 'r', sessionId: 'old', scope: 'directory' }
  return { host, run, agents, sessions, persistence }
}

describe('Dreaming missing host sessions', () => {
  it.each([undefined, { header: {} }])('rejects archived missing or cwd-less records (%s)', async stored => {
    const f = fixture(true, stored)
    await expect(f.host.open('n', f.run)).rejects.toThrow('已保存的记忆改动仍保留')
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('opens an archived persisted session with cwd', async () => {
    const f = fixture(true, { header: { cwd: '/workspace' } })
    expect(await f.host.open('n', f.run)).toBe('old')
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it.each(['open', 'run'] as const)('does not create an empty historical session on %s', async action => {
    const f = fixture(false)
    const result = action === 'open' ? f.host.open('n', f.run) : f.host.run('n', f.run, new AbortController().signal)
    await expect(result).rejects.toThrow(action === 'open' ? '上次整理的宿主会话' : '终止本轮后重新开始')
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it.each(['open', 'run'] as const)('translates resume unknown session on %s', async action => {
    const f = fixture(false, { header: { cwd: '/workspace' } })
    f.agents.resume.mockRejectedValue(new Error('unknown session old'))
    await expect(action === 'open' ? f.host.open('n', f.run) : f.host.run('n', f.run, new AbortController().signal)).rejects.toThrow('已不存在')
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('preserves persistence and resume errors', async () => {
    const f = fixture(true)
    const failure = new Error('permission denied')
    f.persistence.stat.mockRejectedValue(failure)
    await expect(f.host.open('n', f.run)).rejects.toBe(failure)
    const g = fixture(false, { header: { cwd: '/workspace' } })
    g.agents.resume.mockRejectedValue(failure)
    await expect(g.host.open('n', g.run)).rejects.toBe(failure)
  })
})
