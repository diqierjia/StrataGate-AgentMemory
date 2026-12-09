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
  const failedGraphJobs = snapshot.graphProjectionJobs.filter(job => job.status === 'failed' && !job.dismissedAt);
  if (failedGraphJobs.length) {
    // Pre-index completed graph jobs per live event ID by projectorVersion -> max updatedAt,
    // then build suffix maximums so each coverage query is O(log V) instead of O(G).
    const completedByEvent = new Map<string, Map<number, string>>();
    for (const other of snapshot.graphProjectionJobs) {
      if (other.status !== 'completed') continue;
      // Relational comparisons coerce null to 0 and reject undefined/NaN.
      const version = Number(other.projectorVersion);
      if (Number.isNaN(version)) continue;
      for (const eventId of other.sourceEventIds) {
        if (!ids.has(eventId)) continue;
        let byVersion = completedByEvent.get(eventId);
        if (!byVersion) {
          byVersion = new Map();
          completedByEvent.set(eventId, byVersion);
        }
        const prev = byVersion.get(version);
        if (prev === undefined || other.updatedAt > prev) byVersion.set(version, other.updatedAt);
      }
    }
    const coverageIndex = new Map<string, Array<{ version: number; maxUpdatedAt: string }>>();
    for (const [eventId, byVersion] of completedByEvent) {
      const entries = [...byVersion.entries()]
        .map(([version, maxUpdatedAt]) => ({ version, maxUpdatedAt }))
        .sort((a, b) => a.version < b.version ? -1 : a.version > b.version ? 1 : 0);
      for (let i = entries.length - 2; i >= 0; i -= 1) {
        if (entries[i + 1]!.maxUpdatedAt > entries[i]!.maxUpdatedAt) {
          entries[i]!.maxUpdatedAt = entries[i + 1]!.maxUpdatedAt;
        }
      }
      coverageIndex.set(eventId, entries);
    }
    const isCovered = (eventId: string, minVersion: number, afterUpdatedAt: string): boolean => {
      const version = Number(minVersion);
      if (Number.isNaN(version)) return false;
      const entries = coverageIndex.get(eventId);
      if (!entries) return false;
      let lo = 0;
      let hi = entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (entries[mid]!.version < version) lo = mid + 1;
        else hi = mid;
      }
      return lo < entries.length && entries[lo]!.maxUpdatedAt > afterUpdatedAt;
    };
    for (const job of failedGraphJobs) {
      const live = job.sourceEventIds.filter(id => ids.has(id));
      if (!live.length || live.every(id => isCovered(id, job.projectorVersion, job.updatedAt))) {
        stale.push({ kind: 'graph-projection', id: job.id });
      }
    }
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
