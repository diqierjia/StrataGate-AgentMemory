import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { StrataGate } from '@diqier/stratagate'
import { SqliteStorage } from '@diqier/stratagate/sqlite'
import { StrataGateRuntime } from '../src/runtime.js'
import type { DshModelBridge } from '../src/llm.js'
import { handleAdminRequest } from '../src/web.js'

describe('runtime lightweight admin reads', () => {
  it('updates closed settings and returns source content without full loads or exports', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-runtime-light-'))
    const database = join(root, 'memory.db')
    const memory = await StrataGate.open({ database, namespace: 'test', blockTurnSize: 1 })
    const block = (await memory.appendTurn({ user: 'source evidence', assistant: 'answer', assistantToolCalls: [{ name: 'tool', arguments: { x: 1 }, result: 'result' }] }, { deferDerivation: true })).sealedBlock!
    const event = await memory.addEvent({ title: 'event', summary: 'summary', sourceBlockId: block.id, sourceMessageIds: block.l5Raw.map(message => message.id), temporal: {} })
    const full = memory.exportSnapshot()
    await memory.close()
    const runtime = new StrataGateRuntime({ database, namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 2, blockDecayLambda: .4, ingestSubagents: false, maxOutputTokens: 2048 }, { isReady: () => false, onAdaptersUpdated: () => () => {} } as unknown as DshModelBridge)
    const load = vi.spyOn(SqliteStorage.prototype, 'load')
    const save = vi.spyOn(SqliteStorage.prototype, 'save')
    const exportSnapshot = vi.spyOn(StrataGate.prototype, 'exportSnapshot')
    try {
      await runtime.syncConfiguredSettings()
      await (runtime as any).applyBlockDecayLambda(.6)
      await (runtime as any).applyEventDecayLambda(.2)
      await (runtime as any).applyBlockTurnSize(3)
      const model = await runtime.adminReadModel('test')
      expect(model).toMatchObject({ blockTurnSize: 3, blockDecayLambda: .6, eventDecayLambda: .2 })
      expect(await runtime.hasAdminNamespace('test')).toBe(true)
      expect(await runtime.hasAdminNamespace('missing')).toBe(false)
      expect(await runtime.adminTopicStateMeta('test')).toMatchObject({ revision: expect.any(Number) })
      expect((await runtime.adminTopicStateMetas()).map(item => item.namespace)).toContain('test')
      expect((await runtime.adminReadModelEntries()).map(item => item.namespace)).toContain('test')
      await runtime.adminAgentMemories()
      await runtime.adminGraphControl('preview')
      const call = async (target: StrataGateRuntime, url: string) => {
        let status = 0, body = ''
        await handleAdminRequest(target, { method: 'GET', url }, { get statusCode() { return status }, set statusCode(value) { status = value }, setHeader() {}, end(value) { body = value } })
        return { status, body: JSON.parse(body) }
      }
      Object.assign(full, { blockTurnSize: 3, blockDecayLambda: .6, eventDecayLambda: .2 })
      const baseline = { adminSnapshot: async () => full, adminAgentMemoryRetrievalWeight: () => 1 } as unknown as StrataGateRuntime
      for (const url of [`/api/stratagate/sources?namespace=test&eventId=${event.id}`, `/api/stratagate/sources?namespace=test&blockId=${block.id}`, '/api/stratagate/memories?namespace=test&kind=blocks', '/api/stratagate/memories?namespace=test&kind=blocks&q=summary', '/api/stratagate/memories?namespace=test&kind=events', '/api/stratagate/topic-directory?namespace=test']) {
        expect(await call(runtime, url)).toEqual(await call(baseline, url))
      }
      expect((await call(runtime, '/api/stratagate/duplicates?namespace=missing')).status).toBe(404)
      expect(load).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      expect(exportSnapshot).not.toHaveBeenCalled()
    } finally {
      load.mockRestore(); save.mockRestore(); exportSnapshot.mockRestore()
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
