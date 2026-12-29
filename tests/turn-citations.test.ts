import { describe, expect, it } from 'vitest'
import { parseInlineCitations, TurnCitations } from '../src/retrieval/turn-citations.js'
import type { EvidenceTarget } from '../src/retrieval/turn-citations.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TurnCitationStorage } from '../src/retrieval/turn-citations.js'
import { handleAdminRequest } from '../src/web.js'
import type { StrataGateRuntime } from '../src/runtime.js'

function target(id: string, namespace = 'one'): EvidenceTarget {
  return { namespace, eventIds: [id], elementIds: [], citation: { kind: 'event', id, title: id, detailKind: 'eventId', evidenceRef: `event:${id}` } }
}

describe('turn citations', () => {
  it('merges auto retrieval groups and isolates memory snapshots by session', () => {
    const citations = new TurnCitations()
    citations.register('s', 1, 'one', target('a'), 'auto')
    citations.group('s', 1, 'auto', ['[M1]'])
    citations.register('s', 1, 'one', target('b'), 'auto')
    citations.group('s', 1, 'auto', ['[M1]', '[M2]'])
    expect(citations.list('s')[0]?.retrievalGroups).toEqual([{ origin: 'auto', cites: ['[M1]', '[M2]'] }])
    expect(citations.list('other')).toEqual([])
  })
  it('reuses a delivered item across origins and never renumbers within a turn', () => {
    const citations = new TurnCitations()
    expect(citations.register('s', 1, 'one', target('a'), 'auto').cite).toBe('[M1]')
    expect(citations.register('s', 1, 'one', target('b'), 'search').cite).toBe('[M2]')
    const expanded = target('a')
    expanded.citation.expanded = true
    expect(citations.register('s', 1, 'one', expanded, 'expand').cite).toBe('[M1]')
    expect(citations.get('s', 1)?.items[0]?.target.citation.expanded).toBe(true)
    expect(citations.register('s', 1, 'one', target('a', 'two'), 'search').cite).toBe('[M3]')
    expect(citations.register('s', 2, 'one', target('a'), 'search').cite).toBe('[M1]')
  })

  it('recognizes only explicitly listed citations and ignores fabricated IDs', () => {
    expect(parseInlineCitations('[M1] [M2, M3] [M4、M5] [M6]–[M9]')).toEqual(['[M1]', '[M2]', '[M3]', '[M4]', '[M5]', '[M6]', '[M9]'])
    const citations = new TurnCitations()
    citations.register('s', 1, 'one', target('a'), 'search')
    expect(citations.adopt('s', 1, '[M1, M99]').map(item => item.cite)).toEqual(['[M1]'])
  })

  it('keeps the original block citation when it is expanded to a deeper level', () => {
    const citations = new TurnCitations()
    const block: EvidenceTarget = { namespace: 'one', eventIds: [], elementIds: [], citation: {
      kind: 'block', id: 'b', title: 'Block', detailKind: 'blockId', evidenceRef: 'block:b:level:0', level: 0,
    } }
    expect(citations.register('s', 1, 'one', block, 'search').cite).toBe('[M1]')
    const expanded = structuredClone(block)
    expanded.citation.level = 4
    expanded.citation.expanded = true
    expect(citations.register('s', 1, 'one', expanded, 'expand').cite).toBe('[M1]')
    expect(citations.register('s', 1, 'one', block, 'search').cite).toBe('[M1]')
    expect(citations.get('s', 1)?.items[0]?.target.citation).toMatchObject({ level: 4, expanded: true })
  })

  it('persists and replaces per-turn snapshots without mixing sessions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stratagate-citations-'))
    try {
      const storage = new TurnCitationStorage(join(directory, 'test.db'))
      const citations = new TurnCitations()
      citations.register('s', 1, 'one', target('a'), 'search')
      storage.save('s', citations.get('s', 1)!)
      citations.adopt('s', 1, '[M1]')
      storage.save('s', citations.get('s', 1)!)
      expect(storage.list('s')).toMatchObject([{ turn: 1, adoptedCites: ['[M1]'] }])
      expect(storage.list('other')).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('serves a session snapshot through the read-only API', async () => {
    const runtime = { listTurnCitations: (id: string) => id === 's' ? [{ turn: 2, items: [], adoptedCites: [], retrievalGroups: [] }] : [] } as unknown as StrataGateRuntime
    let body = ''
    const res = { statusCode: 0, end: (value: string) => { body = value }, setHeader: () => {} }
    await handleAdminRequest(runtime, { method: 'GET', url: '/api/stratagate/turn-citations?sessionId=s' } as never, res as never)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(body)).toMatchObject({ sessionId: 's', turns: [{ turn: 2 }] })
    await handleAdminRequest(runtime, { method: 'GET', url: '/api/stratagate/turn-citations' } as never, res as never)
    expect(res.statusCode).toBe(400)
  })
})
