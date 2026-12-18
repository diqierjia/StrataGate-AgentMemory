import { describe, expect, it, vi } from 'vitest'
import { normalizeRetrievalAssessment } from '@diqier/stratagate'
import { EvidenceBatches, type EvidenceTarget } from '../src/retrieval/evidence-batches.js'

function evidence(namespace: string): [string, EvidenceTarget] {
  const ref = `event:${namespace}:shared`
  return [ref, {
    namespace, eventIds: ['shared'], elementIds: [],
    citation: { kind: 'event', id: 'shared', title: 'Decision', evidenceRef: ref, detailKind: 'eventId' },
  }]
}

describe('EvidenceBatches', () => {
  it('permits only one writer per batch and releases it after failure', async () => {
    const batches = new EvidenceBatches()
    const first = batches.publish('session', new Map(), [], {})
    const second = batches.publish('session', new Map(), [], {})
    const write = vi.fn(async () => ({}))
    let fail!: (error: Error) => void
    const pending = new Promise<never>((_, reject) => { fail = reject })
    const attempt = batches.close('session', first.batchId, [], () => pending)
    await expect(batches.close('session', first.batchId, [], write)).rejects.toThrow('in progress')
    await expect(batches.assess('session', first.batchId, async refs => normalizeRetrievalAssessment({}, refs)))
      .rejects.toThrow('in progress')
    expect(write).not.toHaveBeenCalled()
    await expect(batches.close('session', second.batchId, [], write)).resolves.toMatchObject({
      unresolvedBatchIds: [first.batchId],
    })
    expect(batches.abandonPending('session')).toEqual([])
    fail(new Error('write failed'))
    await expect(attempt).rejects.toThrow('write failed')
    await expect(batches.close('session', first.batchId, [], write)).resolves.toMatchObject({ unresolvedBatchIds: [] })
  })

  it('keeps the selected refs and completed sources across repeated partial failures', async () => {
    const batches = new EvidenceBatches()
    const batch = batches.publish('session', new Map([evidence('alpha'), evidence('beta'), evidence('gamma')]), [], {})
    const assess = (adopted: string[]) => batches.assess('session', batch.batchId, async refs => normalizeRetrievalAssessment({
      verdict: 'sufficient', evidence_refs: adopted, fit: 'match', missing: '', next_strategy: 'answer',
    }, refs))
    await assess(batch.evidenceRefs)
    const selected = batch.evidenceRefs.slice(0, 2)
    const write = vi.fn(async () => ({}))
    await expect(batches.close('session', batch.batchId, selected, async (_batch, _refs, _duplicates, committed) => {
      committed.add('alpha')
      throw new Error('beta failed')
    })).rejects.toThrow('beta failed')
    expect(batches.pendingBatches('session')).toMatchObject([{ retryEvidenceRefs: selected }])
    await expect(batches.close('session', batch.batchId, [], write)).rejects.toThrow('Retry close')
    await expect(batches.close('session', batch.batchId, batch.evidenceRefs.slice(1), write)).rejects.toThrow('Retry close')
    await expect(assess(batch.evidenceRefs.slice(1))).rejects.toThrow('Retry close')
    expect(write).not.toHaveBeenCalled()
    await assess(batch.evidenceRefs)
    await expect(batches.close('session', batch.batchId, selected, async () => {
      throw new Error('beta unavailable')
    })).rejects.toThrow('beta unavailable')
    const retry = [...selected].reverse()
    const result = await batches.close('session', batch.batchId, [...retry, retry[0]!], async (_batch, refs, duplicates, committed) => {
      expect([...committed]).toEqual(['alpha'])
      return { refs, duplicates }
    })
    expect(result).toMatchObject({ refs: retry, duplicates: [retry[0]], unresolvedBatchIds: [] })
  })

  it('keeps the batch pending after a failed write and closes only the selected batch on retry', async () => {
    const batches = new EvidenceBatches()
    const first = batches.publish('session', new Map([evidence('alpha')]), [], {})
    const second = batches.publish('session', new Map([evidence('beta')]), [], {})
    const ref = first.evidenceRefs[0]!
    await batches.assess('session', first.batchId, async refs => normalizeRetrievalAssessment({
      verdict: 'sufficient', evidence_refs: [ref], fit: 'match', missing: '', next_strategy: 'answer',
    }, refs))
    const before = batches.pendingBatches('session')
    await expect(batches.close('session', first.batchId, [ref], async () => {
      throw new Error('write failed')
    })).rejects.toThrow('write failed')
    expect(batches.pendingBatches('session')).toEqual(before)
    const receipt = await batches.close('session', first.batchId, [` ${ref} `, ref], async (batch, selected, duplicates) => {
      expect(batch.sequence).toBe(1)
      expect(batches.pendingIds('session')).toEqual([first.batchId, second.batchId])
      return { selected, duplicates }
    })
    expect(receipt).toEqual({
      batchId: first.batchId, batchStatus: 'recorded', recorded: true,
      selected: [ref], duplicates: [ref], unresolvedBatchIds: [second.batchId],
    })
  })

  it('rejects foreign sessions, unknown refs and unassessed evidence before writing', async () => {
    const batches = new EvidenceBatches()
    const batch = batches.publish('owner', new Map([evidence('alpha')]), [], {})
    const write = vi.fn(async () => ({}))
    await expect(batches.close('other', batch.batchId, [], write)).rejects.toThrow('Unknown retrieval batch')
    const failure = batches.close('owner', undefined, ['missing', ' ', ...batch.evidenceRefs], write)
    await expect(failure).rejects.toThrow(/"inputIndex":1.*invalid_ref.*"inputIndex":0.*not_in_batch.*"inputIndex":2.*not_adopted/)
    expect(write).not.toHaveBeenCalled()
    expect(batches.pendingIds('owner')).toEqual([batch.batchId])
  })

  it('uses only an unambiguous source from the latest non-abandoned batch in this session', async () => {
    const batches = new EvidenceBatches()
    const source = () => batches.latestSource('session', 'shared', 'eventId', ['alpha', 'beta'])
    const recorded = batches.publish('session', new Map([evidence('alpha')]), [], {})
    await batches.close('session', recorded.batchId, [], async () => ({}))
    batches.publish('other', new Map([evidence('beta')]), [], {})
    expect(source()).toBe('alpha')
    const ambiguous = batches.publish('session', new Map([evidence('alpha'), evidence('beta')]), [], {})
    expect(source()).toBeUndefined()
    expect(batches.abandonPending('session')).toEqual([ambiguous.batchId])
    expect(source()).toBe('alpha')
    expect(batches.latestSource('session', 'shared', 'blockId', ['alpha'])).toBeUndefined()
    expect(batches.latestSource('session', 'shared', 'eventId', ['beta'])).toBeUndefined()
  })
})
