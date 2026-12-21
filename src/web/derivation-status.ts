import {
  DERIVATION_MAX_ATTEMPTS,
  KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
  staleFailedJobs,
  type AdminReadModel,
} from '@diqier/stratagate'

export type DerivationJobState = 'processing' | 'retryable' | 'terminal-failed' | 'completed' | 'blocked'

export interface DerivationJobLike {
  status: string
  attempts: number
  nextRetryAt: string | null
}

export function derivationJobState(job: DerivationJobLike, completed: boolean): DerivationJobState {
  if (completed || job.status === 'succeeded' || job.status === 'skipped' || job.status === 'completed') return 'completed'
  if (job.status === 'running') return 'processing'
  if (job.status === 'pending') return job.attempts < DERIVATION_MAX_ATTEMPTS ? 'processing' : 'blocked'
  if (job.status === 'failed') {
    const retryable = job.attempts < DERIVATION_MAX_ATTEMPTS
      && job.nextRetryAt !== null
      && Number.isFinite(Date.parse(job.nextRetryAt))
    return retryable ? 'retryable' : 'terminal-failed'
  }
  return 'blocked'
}

export function graphProjectionIsProcessing(job: DerivationJobLike): boolean {
  return derivationJobState(job, false) === 'processing'
    || derivationJobState(job, false) === 'retryable'
}

export function summarizeDerivationJobs(
  jobs: ReadonlyArray<DerivationJobLike>,
  completed: (job: { status: string }) => boolean,
): {
  processing: number
  retryable: number
  terminalFailed: number
  completed: number
  blocked: number
} {
  const result = { processing: 0, retryable: 0, terminalFailed: 0, completed: 0, blocked: 0 }
  for (const job of jobs) {
    const state = derivationJobState(job, completed(job))
    if (state === 'processing') result.processing += 1
    else if (state === 'retryable') {
      result.retryable += 1
      result.processing += 1
    } else if (state === 'terminal-failed') result.terminalFailed += 1
    else if (state === 'completed') result.completed += 1
    else result.blocked += 1
  }
  return result
}

/** Read-only graph work view. Retained jobs without a live source are history. */
export function liveGraphProjection(snapshot: AdminReadModel, processing = true) {
  const eventIds = new Set([...snapshot.events, ...snapshot.agentEvents]
    .filter(({ status }) => status !== 'forgotten' && status !== 'archived')
    .map(({ id }) => id))
  const stale = new Set(staleFailedJobs(snapshot, false).filter(job => job.kind === 'graph-projection').map(job => job.id))
  const jobs = snapshot.graphProjectionJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(job.id))) && job.lastError !== 'Graph claim revoked'
    && (processing || job.status === 'completed' || job.status === 'failed') && job.sourceEventIds.some((id) => eventIds.has(id)))
  const status = summarizeDerivationJobs(jobs, (job) => job.status === 'completed')
  const projected = new Set(jobs
    .filter(({ status, projectorVersion }) => status === 'completed' && projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION)
    .flatMap(({ sourceEventIds }) => sourceEventIds.filter((id) => eventIds.has(id)))).size
  const total = eventIds.size
  const complete = projected === total && status.processing === 0 && status.terminalFailed === 0 && status.blocked === 0
  const state = status.processing > 0 ? 'processing' : status.terminalFailed > 0 ? 'failed' : complete ? 'complete' : 'incomplete'
  return {
    jobs, status,
    migration: {
      projected, total,
      pending: jobs.filter(({ status }) => status === 'pending').length,
      running: jobs.filter(({ status }) => status === 'running').length,
      failed: status.terminalFailed, retryable: status.retryable, processing: status.processing, state, complete,
    },
  }
}
