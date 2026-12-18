import { validateArgs } from '@deepseek-ai/dsh-tools'
import type { MemoryCitation, RetrievalAssessment } from '@diqier/stratagate'

export interface EvidenceTarget {
  eventIds: string[]
  elementIds: string[]
  citation: Omit<MemoryCitation, 'batchId'>
  namespace?: string
  workspace?: string
}

export interface BatchEvidence {
  id: string
  sequence: number
  refs: ReadonlyMap<string, EvidenceTarget>
  assessment?: RetrievalAssessment
}

interface RetrievalBatch extends BatchEvidence {
  status: 'unresolved' | 'recorded' | 'abandoned'
  recording?: boolean
  partial?: { refs: Set<string>; committedNamespaces: Set<string> }
}

interface SessionBatches {
  batches: Map<string, RetrievalBatch>
  latest: RetrievalBatch | undefined
}

interface RecordRefIssue {
  inputIndex: number
  ref: string
  reason: 'invalid_ref' | 'not_in_batch' | 'not_adopted'
  detail: string
}

function selectEvidence(batch: RetrievalBatch, evidenceRefs: readonly string[]) {
  const selected = new Map<string, number>()
  const duplicateEvidenceRefs: string[] = []
  const issues: RecordRefIssue[] = []
  for (const [inputIndex, value] of evidenceRefs.entries()) {
    const ref = value.trim()
    if (!ref) {
      issues.push({
        inputIndex, ref, reason: 'invalid_ref',
        detail: 'Evidence refs must be non-empty strings returned by the selected retrieval batch.',
      })
    } else if (selected.has(ref)) {
      duplicateEvidenceRefs.push(ref)
    } else {
      selected.set(ref, inputIndex)
    }
  }
  const assessment = batch.assessment
  const assessedRefs = new Set(assessment?.verdict === 'sufficient' ? assessment.evidenceRefs : [])
  for (const [ref, inputIndex] of selected) {
    if (!batch.refs.has(ref)) {
      issues.push({
        inputIndex, ref, reason: 'not_in_batch',
        detail: `This ref was not returned by batch ${batch.id}.`,
      })
    } else if (!assessedRefs.has(ref)) {
      issues.push({
        inputIndex, ref, reason: 'not_adopted',
        detail: assessment?.verdict === 'sufficient'
          ? `This ref was not adopted by the sufficient assessment for batch ${batch.id}.`
          : `Batch ${batch.id} has no sufficient assessment that adopts this ref.`,
      })
    }
  }
  return { selectedRefs: [...selected.keys()], duplicateEvidenceRefs, issues }
}

export class EvidenceBatches {
  private readonly sessions = new Map<string, SessionBatches>()
  private sequence = 0

  publish(sessionId: string, refs: ReadonlyMap<string, EvidenceTarget>, results: unknown, metadata: Record<string, unknown>) {
    const sequence = this.sequence + 1
    const id = `batch_${sequence}`
    const output = { batchId: id, evidenceRefs: [...refs.keys()], results, ...metadata }
    if (validateArgs({ retrieval: { type: 'json', required: true } }, { retrieval: output }).length) {
      throw new TypeError('StrataGate retrieval output is not lossless JSON')
    }
    const session = this.sessions.get(sessionId) ?? { batches: new Map<string, RetrievalBatch>(), latest: undefined }
    const batch: RetrievalBatch = { id, sequence, refs, status: 'unresolved' }
    session.batches.set(id, batch)
    session.latest = batch
    this.sessions.set(sessionId, session)
    this.sequence = sequence
    return output
  }

  latestSource(sessionId: string, id: string, detailKind: MemoryCitation['detailKind'] | undefined, matches: readonly string[]) {
    const sources = new Set<string>()
    for (const target of this.sessions.get(sessionId)?.latest?.refs.values() ?? []) {
      if (target.citation.id === id && target.citation.detailKind === detailKind && target.namespace && matches.includes(target.namespace)) {
        sources.add(target.namespace)
      }
    }
    return sources.size === 1 ? [...sources][0] : undefined
  }

  async assess(sessionId: string, batchId: string | undefined, evaluate: (refs: ReadonlySet<string>) => Promise<RetrievalAssessment>) {
    const batch = this.requirePending(sessionId, batchId, 'assess')
    const assessment = await evaluate(new Set(batch.refs.keys()))
    this.requirePending(sessionId, batch.id, 'assess')
    if (batch.partial && (assessment.verdict !== 'sufficient' ||
      [...batch.partial.refs].some(ref => !assessment.evidenceRefs.includes(ref)))) {
      throw this.retryError(sessionId, batch, batch.partial.refs)
    }
    batch.assessment = assessment
    return {
      batchId: batch.id,
      batchStatus: batch.status,
      latestBatchId: this.sessions.get(sessionId)?.latest?.id,
      ...assessment,
    }
  }

  async close<Result>(
    sessionId: string,
    batchId: string | undefined,
    evidenceRefs: readonly string[],
    record: (batch: Readonly<BatchEvidence>, refs: string[], duplicates: string[], committedNamespaces: Set<string>) => Promise<Result>,
  ) {
    const batch = this.requirePending(sessionId, batchId, 'close')
    const { selectedRefs, duplicateEvidenceRefs, issues } = selectEvidence(batch, evidenceRefs)
    if (issues.length) {
      throw this.batchError(sessionId, batch, 'memory_evidence rejected invalid evidence refs.', issues)
    }
    const partial = batch.partial
    if (partial && (selectedRefs.length !== partial.refs.size || selectedRefs.some(ref => !partial.refs.has(ref)))) {
      throw this.retryError(sessionId, batch, partial.refs)
    }
    const committedNamespaces = partial?.committedNamespaces ?? new Set<string>()
    batch.recording = true
    try {
      const result = await record(batch, selectedRefs, duplicateEvidenceRefs, committedNamespaces)
      batch.status = 'recorded'
      delete batch.partial
      return {
        batchId: batch.id,
        batchStatus: batch.status,
        recorded: true,
        ...result,
        unresolvedBatchIds: this.pendingIds(sessionId),
      }
    } catch (error) {
      if (committedNamespaces.size) batch.partial = { refs: new Set(selectedRefs), committedNamespaces }
      throw error
    } finally {
      delete batch.recording
    }
  }

  private pending(sessionId: string) {
    return [...(this.sessions.get(sessionId)?.batches.values() ?? [])].filter(batch => batch.status === 'unresolved')
  }

  pendingIds(sessionId: string): string[] {
    return this.pending(sessionId).map(batch => batch.id)
  }

  pendingBatches(sessionId: string) {
    return this.pending(sessionId).map(batch => ({
      batchId: batch.id,
      evidenceRefs: [...batch.refs.keys()],
      ...(batch.partial ? { retryEvidenceRefs: [...batch.partial.refs] } : {}),
      assessment: batch.assessment
        ? { sufficiency: batch.assessment.verdict, adoptedRefs: [...batch.assessment.evidenceRefs] } : null,
    }))
  }

  abandonPending(sessionId: string): string[] {
    const session = this.sessions.get(sessionId)
    if (!session) return []
    const abandoned: string[] = []
    let latest: RetrievalBatch | undefined
    for (const batch of session.batches.values()) {
      if (batch.status === 'unresolved' && !batch.recording) {
        batch.status = 'abandoned'
        delete batch.partial
        abandoned.push(batch.id)
      } else if (batch.status === 'recorded') {
        latest = batch
      }
    }
    if (session.latest?.status === 'abandoned') session.latest = latest
    return abandoned
  }

  private requirePending(sessionId: string, batchId: string | undefined, action: 'assess' | 'close') {
    const session = this.sessions.get(sessionId)
    const requested = batchId?.trim()
    const batch = requested ? session?.batches.get(requested) : session?.latest
    const operation = `memory_evidence ${action}`
    if (!batch) {
      const available = [...(session?.batches.values() ?? [])].filter(item => item.status !== 'abandoned').map(item => item.id)
      throw new Error([
        `${operation} could not select a retrieval batch.`,
        requested ? `Unknown retrieval batch: ${requested}.` : 'No StrataGate retrieval batch exists for this session.',
        `Latest batch: ${session?.latest?.id ?? 'none'}.`,
        `Unresolved batches: ${JSON.stringify(this.pendingIds(sessionId))}.`,
        `Available batches: ${JSON.stringify(available)}.`,
      ].join(' '))
    }
    if (batch.status === 'abandoned') throw new Error(`${operation}: Batch ${batch.id} was abandoned and cannot be used.`)
    if (batch.recording) throw this.batchError(sessionId, batch, `Batch ${batch.id} already has a usage receipt in progress.`)
    if (batch.status === 'recorded') {
      const reason = action === 'assess' ? 'cannot be assessed again' : 'has no pending usage receipt'
      throw this.batchError(sessionId, batch, `Batch ${batch.id} was already recorded and ${reason}.`)
    }
    return batch
  }

  private retryError(sessionId: string, batch: RetrievalBatch, refs: Set<string>) {
    return this.batchError(sessionId, batch,
      `Batch ${batch.id} was partially recorded. Retry close with evidence_refs: ${JSON.stringify([...refs])}.`)
  }

  private batchError(sessionId: string, batch: RetrievalBatch, summary: string, invalidEvidenceRefs: RecordRefIssue[] = []) {
    const latest = this.sessions.get(sessionId)?.latest
    return new Error([
      summary,
      `Invalid evidence refs: ${JSON.stringify(invalidEvidenceRefs)}.`,
      `Requested batch: ${batch.id} (status=${batch.status}, assessment=${batch.assessment?.verdict ?? 'not_assessed'}).`,
      `Latest batch: ${latest?.id ?? 'none'}${latest ? ` (status=${latest.status}, assessment=${latest.assessment?.verdict ?? 'not_assessed'})` : ''}.`,
      `Unresolved batches: ${JSON.stringify(this.pendingIds(sessionId))}.`,
      `Available refs for ${batch.id}: ${JSON.stringify([...batch.refs.keys()])}.`,
      `Adopted refs for ${batch.id}: ${JSON.stringify(batch.assessment?.evidenceRefs ?? [])}.`,
    ].join(' '))
  }
}
