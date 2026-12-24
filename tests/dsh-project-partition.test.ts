import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DshProjectPartitions, projectKey } from '../src/dsh-project-partitions.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'sg-project-partition-'))
  const database = join(root, 'memory.db')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE memory_spaces(namespace TEXT PRIMARY KEY); CREATE TABLE blocks(namespace TEXT, thread_id TEXT); CREATE TABLE messages(namespace TEXT, thread_id TEXT)')
  const workspaces = new Map<string, any>()
  const envs = new Map<string, any>()
  const registry = {
    list: vi.fn(() => [...workspaces.values()]),
    resolveBySession: vi.fn((id: string) => [...workspaces.values()].find(w => w.sessionIds.includes(id))),
    findByMainDirectory: vi.fn(async (dir: string) => [...workspaces.values()].filter(w => envs.get(w.defaultEnvironmentId)?.resources[0]?.path === dir)),
    environments: { get: (id: string) => envs.get(id), mainDirectory: (id: string) => envs.get(id)?.resources[0]?.path },
  }
  const add = (id: string, dirs: string[], sessionIds: string[] = []) => {
    const w = { id, title: `Project ${id}`, defaultEnvironmentId: `env-${id}`, sessionIds }
    workspaces.set(id, w); envs.set(w.defaultEnvironmentId, { resources: dirs.map(path => ({ kind: 'dir', path })) })
    return w
  }
  const instances: DshProjectPartitions[] = []
  const open = async () => { const p = new DshProjectPartitions(database, 'dsh', registry); instances.push(p); await p.initialize(); return p }
  cleanups.push(async () => { for (const p of instances) await p.close(); db.close(); await rm(root, { recursive: true, force: true }) })
  return { root, database, db, workspaces, envs, registry, add, open }
}

describe('DSH 0.4 project memory partitions', () => {
  it('does not scan an older host registry without the 0.4 capability', async () => {
    const models = { onAdaptersUpdated: () => () => {}, isReady: () => false } as any
    const runtime = new StrataGateRuntime({ database: ':memory:', namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
    try {
      const list = vi.fn(() => { throw new Error('must not scan') })
      await runtime.initializeWorkspaceRegistry({ list } as any)
      const session = { id: 'legacy', header: { cwd: 'C:\\project' } } as any
      for (let i = 0; i < 1000; i++) expect(runtime.namespaceFor(session)).toBe(`dsh:project:${projectKey(session.header.cwd)}`)
      expect(list).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it('keeps one UUID namespace across directory changes with a pure map hot path', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'); const extra = join(f.root, 'extra')
    f.add('A', [dir], ['s1']); const p = await f.open()
    expect(p.namespace('s1', dir)).toBe('dsh:workspace:A')
    f.envs.set('env-A', { resources: [{ kind: 'dir', path: extra }, { kind: 'dir', path: dir }] })
    p.onDomainChange({ domain: 'workspace', table: 'environments', key: 'env-A', operation: 'put', value: f.envs.get('env-A') })
    p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'put', value: { ...f.workspaces.get('A'), sessionIds: ['s1', 's2'] } })
    expect(p.namespace('s2', extra)).toBe('dsh:workspace:A')
    f.registry.list.mockClear(); f.registry.resolveBySession.mockClear(); f.registry.findByMainDirectory.mockClear()
    const prepare = vi.spyOn((p as any).db, 'prepare')
    for (let i = 0; i < 1000; i++) expect(p.namespace('s2', extra)).toBe('dsh:workspace:A')
    expect(f.registry.list).not.toHaveBeenCalled(); expect(f.registry.resolveBySession).not.toHaveBeenCalled(); expect(f.registry.findByMainDirectory).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled(); prepare.mockRestore()
  })

  it('inherits only the main legacy namespace and preserves daily notes and other old partitions', async () => {
    const f = await fixture(); const main = join(f.root, 'main'), extra = join(f.root, 'extra')
    const legacy = `dsh:project:${projectKey(main)}`, other = `dsh:project:${projectKey(extra)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy); f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(other)
    const daily = join(f.root, 'daily', `ns-${createHash('sha256').update(legacy).digest('hex')}`); await mkdir(daily, { recursive: true })
    f.add('A', [main, extra], ['s1']); const p = await f.open()
    expect(p.namespace('s1', main)).toBe(legacy)
    expect(f.db.prepare('SELECT namespace FROM memory_spaces ORDER BY namespace').all()).toHaveLength(2)
    expect(p.metadata()[0]).toMatchObject({ namespace: legacy, directories: [main, extra] })
  })

  it('inherits legacy data when the workspace registry has not published its new ordering yet', async () => {
    const f = await fixture(); const dir = join(f.root, 'legacy'), legacy = `dsh:project:${projectKey(dir)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    const p = await f.open()
    const workspace = f.add('new-project', [dir], ['s'])
    f.registry.findByMainDirectory.mockResolvedValueOnce([])
    p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: workspace.id, operation: 'put', value: workspace })
    await p.ready('s')
    expect(p.namespace('s', dir)).toBe(legacy)
  })

  it('isolates ambiguous projects and never reuses a deleted project binding', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'); const legacy = `dsh:project:${projectKey(dir)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    f.add('A', [dir], ['s1']); f.add('B', [dir], ['s2']); const p = await f.open()
    expect(p.namespace('s1', dir)).toBe('dsh:workspace:A'); expect(p.namespace('s2', dir)).toBe('dsh:workspace:B')
    expect(await p.knownSessionNamespace('s1')).toBe('dsh:workspace:A'); expect(await p.knownSessionNamespace('s2')).toBe('dsh:workspace:B')
    expect(await p.knownSessionNamespace('unknown')).toBeUndefined()
    f.workspaces.delete('A'); p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'deleted' })
    expect(p.metadata().find(item => item.projectId === 'A')?.deletedAt).toBeTruthy()
    const c = f.add('C', [dir], ['s3']); p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'C', operation: 'put', value: c })
    await p.ready('s3'); expect(p.namespace('s3', dir)).toBe('dsh:workspace:C')
  })

  it('tracks late attachment and preserves committed but not empty sessions when moved', async () => {
    const f = await fixture(); const a = join(f.root, 'a'), b = join(f.root, 'b')
    const wa = f.add('A', [a]); const wb = f.add('B', [b]); const p = await f.open()
    expect(p.namespace('empty', a)).toBe(`dsh:project:${projectKey(a)}`)
    wa.sessionIds = ['empty', 'written']; p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'put', value: wa })
    await p.ready('written'); p.commit('written', p.namespace('written', a))
    wa.sessionIds = []; p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'put', value: wa })
    wb.sessionIds = ['empty', 'written']; p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'B', operation: 'put', value: wb })
    expect(p.namespace('empty', a)).toBe('dsh:workspace:B'); expect(p.namespace('written', a)).toBe('dsh:workspace:A')
    expect(p.namespace('cli', a)).toBe(`dsh:project:${projectKey(a)}`)
    const reopened = await f.open()
    expect(reopened.namespace('written', a)).toBe('dsh:workspace:A')
    expect(reopened.namespace('empty', a)).toBe('dsh:workspace:B')
  })

  it('does not mistake a newly created empty CLI space for a pre-upgrade legacy space', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'), legacy = `dsh:project:${projectKey(dir)}`
    const p = await f.open(); p.noteTemporaryNamespace(legacy)
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    const project = f.add('A', [dir], ['s'])
    p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'put', value: project })
    await p.ready('s'); expect(p.namespace('s', dir)).toBe('dsh:workspace:A')
  })

  it('excludes concurrent writers before either can write a different namespace', async () => {
    const f = await fixture(); const a = join(f.root, 'a'), b = join(f.root, 'b')
    f.add('A', [a], ['s']); f.add('B', [b])
    const first = await f.open(), second = await f.open()
    first.reserve('s', 'dsh:workspace:A')
    expect(() => second.reserve('s', 'dsh:workspace:B')).toThrow('another process')
    first.release('s')
    second.reserve('s', 'dsh:workspace:B')
    second.release('s')
    expect(f.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE session_id=?').get('s')).toBeUndefined()
  })

  it('preserves a deleted legacy claim when the same directory is recreated', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'), legacy = `dsh:project:${projectKey(dir)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    f.add('A', [dir], ['old']); const p = await f.open()
    expect(p.namespace('old', dir)).toBe(legacy)
    f.workspaces.delete('A'); p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'deleted' })
    const replacement = f.add('B', [dir], ['new'])
    p.onDomainChange({ domain: 'workspace', table: 'workspaces', key: 'B', operation: 'put', value: replacement })
    await p.ready('new'); expect(p.namespace('new', dir)).toBe('dsh:workspace:B')
    expect(p.metadata().find(project => project.projectId === 'A')).toMatchObject({ namespace: legacy, title: 'Project A', deletedAt: expect.any(String) })
  })

  it('inherits a notes-only namespace without creating or moving any memory row', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'), legacy = `dsh:project:${projectKey(dir)}`
    await mkdir(join(f.root, 'daily', `ns-${createHash('sha256').update(legacy).digest('hex')}`), { recursive: true })
    f.add('A', [dir], ['s']); const p = await f.open()
    expect(p.namespace('s', dir)).toBe(legacy)
    expect(f.db.prepare('SELECT * FROM memory_spaces').all()).toHaveLength(0)
  })

  it('lets only the project with matching historical sessions claim an ambiguous legacy namespace', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'), legacy = `dsh:project:${projectKey(dir)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    f.db.prepare('INSERT INTO blocks VALUES (?, ?)').run(legacy, 'old')
    f.add('A', [dir], ['old']); f.add('B', [dir], ['new']); const p = await f.open()
    expect(p.namespace('old', dir)).toBe(legacy)
    expect(p.namespace('new', dir)).toBe('dsh:workspace:B')
  })

  it('restarts a pending inheritance decision when the main directory changes', async () => {
    const f = await fixture(); const old = join(f.root, 'old'), next = join(f.root, 'next')
    const oldNamespace = `dsh:project:${projectKey(old)}`, newNamespace = `dsh:project:${projectKey(next)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(oldNamespace)
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(newNamespace)
    let finish!: (value: any[]) => void
    f.registry.findByMainDirectory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    f.add('A', [old], ['s'])
    const p = new DshProjectPartitions(f.database, 'dsh', f.registry)
    cleanups.unshift(() => p.close())
    const initialization = p.initialize()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const value = { resources: [{ kind: 'dir', path: next }] }
    f.envs.set('env-A', value)
    p.onDomainChange({ domain: 'workspace', table: 'environments', key: 'env-A', operation: 'put', value })
    finish([f.workspaces.get('A')]); await initialization
    expect(p.namespace('s', next)).toBe(newNamespace)
  })

  it('pins a legacy session with persisted conversation before following a new project', async () => {
    const f = await fixture(); const dir = join(f.root, 'main'), legacy = `dsh:project:${projectKey(dir)}`
    f.db.prepare('INSERT INTO memory_spaces VALUES (?)').run(legacy)
    f.db.prepare('INSERT INTO blocks VALUES (?, ?)').run(legacy, 'old-session')
    f.add('A', [join(f.root, 'other')], ['old-session']); const p = await f.open()
    await p.ready('old-session')
    expect(p.namespace('old-session', dir)).toBe(legacy)
    const reopened = await f.open(); expect(reopened.namespace('old-session', dir)).toBe(legacy)
  })

  it('pins a real runtime turn and keeps its namespace after a project move', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sg-project-runtime-'))
    const database = join(root, 'memory.db'), main = join(root, 'main'), other = join(root, 'other')
    const a = { id: 'A', title: 'A', defaultEnvironmentId: 'env-A', sessionIds: ['real-session'] }
    const b = { id: 'B', title: 'B', defaultEnvironmentId: 'env-B', sessionIds: [] as string[] }
    const registry = { list: () => [a, b], resolveBySession: () => undefined,
      environments: { get: (id: string) => ({ resources: [{ kind: 'dir', path: id === 'env-A' ? main : other }] }) } }
    const models = { isReady: () => false, onAdaptersUpdated: () => () => {}, summarizer: async () => ({}), extractor: async () => ({}) } as any
    const runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 4, blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 }, models)
    cleanups.push(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
    await runtime.initializeWorkspaceRegistry(registry)
    const session = Session.create('real-session' as never)
    const events = [session.append('turn/start', { turn: 1 }),
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      session.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'world' }], source: { provider: 'test', model: 'test' } }), stream: [] }, { surfaceOp: 'append' }),
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
    for (const event of events) runtime.acceptEvent(session, event)
    await runtime.flush()
    a.sessionIds = []; b.sessionIds = ['real-session']
    runtime.onWorkspaceDomainChange({ domain: 'workspace', table: 'workspaces', key: 'A', operation: 'put', value: a })
    runtime.onWorkspaceDomainChange({ domain: 'workspace', table: 'workspaces', key: 'B', operation: 'put', value: b })
    expect(runtime.namespaceFor(session)).toBe('dsh:workspace:A')
    const db = new DatabaseSync(database, { readOnly: true })
    try { expect(db.prepare('SELECT namespace, committed FROM stratagate_dsh_session_bindings WHERE session_id=?').get('real-session')).toMatchObject({ namespace: 'dsh:workspace:A', committed: 1 }) } finally { db.close() }
  })
})
