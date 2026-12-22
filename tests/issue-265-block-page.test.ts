import { describe, expect, it, vi } from 'vitest'
import { StrataGate } from '@diqier/stratagate'
import type { Session } from '@deepseek-ai/dsh-session'
import { StrataGateRuntime } from '../src/runtime.js'

describe('Block page lightweight reads', () => {
  it('keeps pagination and empty status without exporting the full snapshot', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1, summarizer: async () => ({ l0Title: 'turn', l0Tags: [], l1Summary: 'turn', l2Keypoints: [], shouldExtract: false }) })
    try {
      for (let i = 0; i < 3; i++) await memory.appendTurn({ user: `turn ${i}`, assistant: 'ok', threadId: 't1' })
      await memory.appendTurn({ user: 'tail', assistant: 'ok', threadId: 't2' }, { deferProcessing: true })
      const runtime = Object.create(StrataGateRuntime.prototype) as { blockPage: (session: Session, memory: StrataGate, namespace: string, scope: 'session' | 'namespace', options: object) => { results: unknown[]; status: Record<string, unknown> } }
      const spy = vi.spyOn(memory, 'exportSnapshot')
      const page = runtime.blockPage({ id: 't1' } as Session, memory, 'ns', 'session', { limit: 1, offset: 1, order: 'latest' })
      expect(page.results).toHaveLength(1)
      expect(page.status).toMatchObject({ total: 3, nextOffset: 2, namespaceBlockCount: 3, emptyReason: null })
      expect(page.status.latestBlockId).toBe(memory.listBlocks()[2]!.id)
      const empty = runtime.blockPage({ id: 't2' } as Session, memory, 'ns', 'session', {})
      expect(empty.status).toMatchObject({ total: 0, openTailCount: 2, emptyReason: 'open_tail_pending' })
      expect(spy).not.toHaveBeenCalled()
    } finally { await memory.close() }
  })
})
