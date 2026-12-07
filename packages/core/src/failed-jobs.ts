import type { AdminReadModel } from './storage.js';
import { memoryTopicEventFingerprint, memoryTopicUnfinishedJobEventIds } from './topics.js';

export type FailedJobKind = 'block-summary' | 'event-extraction' | 'graph-projection' | 'topic-projection';
export type FailedJobRef = { kind: FailedJobKind; id: string };

/** Classify retained failure records without modifying their inputs or audit history. */
export function staleFailedJobs(snapshot: AdminReadModel, includeTopics = true): FailedJobRef[] {
  const stale: FailedJobRef[] = [];
  const blocks = new Map(snapshot.blocks.map(block => [block.id, block]));
  const skipped = new Set(snapshot.summaryJobs.filter(job => job.status === 'skipped').map(job => job.blockId));
  for (const [kind, jobs] of [['block-summary', snapshot.summaryJobs], ['event-extraction', snapshot.extractionJobs]] as const) {
    for (const job of jobs) {
      if (job.status !== 'failed' || job.dismissedAt) continue;
      const block = blocks.get(job.blockId);
      const hasResult = kind === 'block-summary'
        ? !!block?.l0Title && !!block.l1Summary && Array.isArray(block.l2Keypoints)
        : block?.processingStatus === 'ready';
      if (!block || skipped.has(job.blockId) || hasResult) stale.push({ kind, id: job.blockId });
    }
  }
  const events = [...snapshot.events, ...snapshot.agentEvents].filter(event => event.status === 'active' || event.status === 'superseded');
  const ids = new Set(events.map(event => event.id));
  for (const job of snapshot.graphProjectionJobs) {
    if (job.status !== 'failed' || job.dismissedAt) continue;
    const live = job.sourceEventIds.filter(id => ids.has(id));
    const covered = new Set(snapshot.graphProjectionJobs.filter(other => other.status === 'completed'
      && other.updatedAt > job.updatedAt && other.projectorVersion >= job.projectorVersion).flatMap(other => other.sourceEventIds));
    if (!live.length || live.every(id => covered.has(id))) stale.push({ kind: 'graph-projection', id: job.id });
  }
  const state = includeTopics ? snapshot.memoryTopicState : undefined;
  if (state) {
    const versions = new Map(events.filter(event => event.status === 'active').map(event => [event.id, memoryTopicEventFingerprint(event)]));
    for (const job of state.jobs) if (job.status === 'failed' && !job.dismissedAt
      && (job.superseded || !memoryTopicUnfinishedJobEventIds(job, state, versions).length)) {
      stale.push({ kind: 'topic-projection', id: job.id });
    }
  }
  return stale;
}
