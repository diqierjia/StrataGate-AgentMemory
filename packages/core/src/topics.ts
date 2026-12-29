import { isTerminalModelError } from './model-error.js';
import { createHash, randomUUID } from 'node:crypto';
import { bm25Rank, weightedSearchTokens } from './search.js';
import { normalizeEventTemporal, previewMemoryTitle } from './events.js';
import type { EventCard } from './types.js';
import { LEGACY_TOPIC_OVERVIEW_SECTION_ERROR, TopicProjectionError, safeTopicDiagnostics, validateTopicOverviewText, type TopicProjectionDiagnostics } from './topic-diagnostics.js';
import { uniqueTopicOverviewEntries, type TopicOverviewRepairRequirement } from './topic-overview-repair.js';
import { pruneSettledDreamingRun, updateDreaming, type DreamingCommand, type DreamingEventRollbackRecord, type DreamingRun } from './dreaming.js';

export const MEMORY_TOPIC_PROJECTOR_VERSION = 3;
export const TOPIC_BATCH_LIMIT = 12;
export const TOPIC_CANDIDATE_LIMIT = 12;
export const TOPIC_MAX_ATTEMPTS = 3;
export const TOPIC_RECOVERY_VERSION = 3;
export const TOPIC_LEASE_MS = 5 * 60_000;
export type MemoryTopicOverviewKind = 'history' | 'decision' | 'change' | 'open-question' | 'scope' | 'experience';

export interface MemoryTopicOverview {
  kind: MemoryTopicOverviewKind;
  /** Lasting category within a chapter, not a single Event, version or incident. */
  title?: string;
  text: string;
  sourceEventIds: string[];
}

export interface MemoryTopicSection {
  /** Optional stable navigation identity assigned on a Dreaming edit. */
  id?: string;
  title: string;
  /** Directory membership, independent of overview evidence. */
  sourceEventIds: string[];
}

export interface MemoryTopic {
  sectionAliases?: Record<string, string>;
  id: string;
  title: string;
  description: string;
  sourceEventIds: string[];
  overview: MemoryTopicOverview[];
  /** Absent only in legacy snapshots/proposals; migrate from overview sources. */
  sections?: MemoryTopicSection[];
  createdAt: string;
  updatedAt: string;
  coverage: { totalEvents: number; summarizedEvents: number; omittedEvents: number; unassignedEvents?: number };
  isFallback?: boolean;
}

export interface TopicProjectionCandidate {
  id: string;
  title: string;
  description: string;
  overview: MemoryTopicOverview[];
  /** Lightweight labels, including sections outside overview; repairs report omissions. */
  sectionTitles?: string[];
  sectionTitlesOmitted?: number;
  /** Only sources actually exposed in this bounded candidate, not all members. */
  sourceEventIds: string[];
  totalSourceEvents: number;
}

export interface TopicProjectionCatalogEntry {
  id: string;
  title: string;
}

export interface TopicProjectionContext {
  jobId: string;
  overviewRepairRequirements?: TopicOverviewRepairRequirement[] | undefined;
  events: EventCard[];
  existingTopics: TopicProjectionCandidate[];
  /** Lightweight catalog of remaining chapters outside the detailed shortlist so the model can reuse ids instead of colliding on titles. */
  otherExistingTopics?: TopicProjectionCatalogEntry[];
  /** Extremely large sources are navigation-only until read in full. */
  truncatedEventIds?: string[];
  /** Upgrade repair: assign this batch within its existing chapter only. */
  sectionBackfillTopicId?: string;
}

export interface TopicProjectionProposal {
  topicId?: string;
  title: string;
  description: string;
  sourceEventIds: string[];
  overview: MemoryTopicOverview[];
  sections?: MemoryTopicSection[];
}

export interface TopicProjectionResult { topics: TopicProjectionProposal[] }
export type TopicProjector = (context: TopicProjectionContext) => Promise<TopicProjectionResult>;

export interface StoredMemoryTopic extends Omit<MemoryTopic, 'coverage' | 'isFallback'> {
  dreamingManaged?: boolean;
  sourceVersions: Record<string, string>;
  /** All inputs read to derive cached language, including uncited background. */
  dependencyVersions?: Record<string, string>;
  projectorVersion: number;
  invalidated: boolean;
}

export interface TopicProjectionJob {
  dismissedAt?: string;
  id: string;
  sourceEventIds: string[];
  sourceVersions: Record<string, string>;
  /** Includes every source behind every supplied topic, even non-displayed members. */
  dependencyVersions: Record<string, string>;
  candidateVersions: Record<string, string>;
  context: TopicProjectionContext | null;
  projectorVersion: number;
  status: 'pending' | 'running' | 'completed' | 'failed';
  attempts: number;
  topicIds: string[];
  lastError: string | null;
  nextRetryAt: string | null;
  createdAt: string;
  updatedAt: string;
  leaseUntil?: string | null;
  superseded?: boolean;
  sectionBackfillTopicId?: string;
  diagnostics?: TopicProjectionDiagnostics | undefined;
  /** Legacy unsaved-draft metadata; ignored by current projection/commit rules. */
  overviewRepairRequirements?: TopicOverviewRepairRequirement[] | undefined;
  /** Bounded binary split ancestry; manual retry starts a fresh cycle. */
  splitDepth?: number;
  /** Chapter ids promoted into the next retry shortlist after an unexposed-label collision. */
  hintTopicIds?: string[];
  /** One explicit user retry attempt, consumed atomically when claimed. */
  manualAttemptPending?: boolean;
}

export type TopicProjectionMode = 'all' | 'incremental' | 'bootstrap';

export interface TopicBootstrapState {
  projectorVersion: number;
  /** Frozen at writer open; newly added/changed sources have priority. */
  sourceVersions: Record<string, string>;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt: string | null;
  /** Exhausted inputs remain navigable through fallback, without paid retries. */
  failedEvents: number;
}

export interface MemoryTopicState {
  failedJobDeferrals?: Record<string, { version: string; reason: string; updatedAt: string }>;
  dreaming?: DreamingRun;
  dreamingWatermark?: Record<string, string>;
  lastAutoDreamingAt?: string;
  dreamingSnapshots?: DreamingEventRollbackRecord[];
  topics: StoredMemoryTopic[];
  jobs: TopicProjectionJob[];
  projectedVersions: Record<string, string>;
  bootstrap?: TopicBootstrapState;
  /** Unchanged old inputs invalidated by another dependency; share the historical budget. */
  rebuildVersions?: Record<string, string>;
  /** Writer-open upgrade marker, independent of the prose projector version. */
  sectionMembershipVersion?: number;
  /** Durable writer-open marker: never reset retries on reads or restarts. */
  recoveryVersion?: number;
  /** Missing relations, keyed by chapter and immutable Event fingerprint. */
  sectionBackfill?: Record<string, Record<string, string>>;
}

const DIGEST_CACHE = new Map<string, string>();
const DIGEST_CACHE_LIMIT = 80_000;
// Include the original order in the cache key: localeCompare can consider two
// distinct keys equal, in which case the stable sort preserves their order.
const SORTED_KEYS_CACHE = new Map<string, string[]>();
const SORTED_KEYS_CACHE_LIMIT = 512;

function canonicalKeys(obj: Record<string, unknown>): string[] {
  const keys = Object.keys(obj);
  if (keys.length < 2) return keys;
  const signature = JSON.stringify(keys);
  const cached = SORTED_KEYS_CACHE.get(signature);
  if (cached) return cached;
  keys.sort((a, b) => a.localeCompare(b));
  if (SORTED_KEYS_CACHE.size >= SORTED_KEYS_CACHE_LIMIT) SORTED_KEYS_CACHE.clear();
  SORTED_KEYS_CACHE.set(signature, keys);
  return keys;
}

/**
 * Allocation-light canonical JSON serializer matching JSON.stringify(canonical(value))
 * byte-for-byte, without allocating intermediate sorted object copies.
 */
function canonicalJson(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ',';
      const item = canonicalJson(value[i]);
      out += item === undefined ? 'null' : item;
    }
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = canonicalKeys(obj);
  let out = '{';
  let written = false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const serialized = canonicalJson(obj[key]);
    if (serialized === undefined) continue;
    if (written) out += ',';
    out += `${JSON.stringify(key)}:${serialized}`;
    written = true;
  }
  return `${out}}`;
}

function digest(value: unknown): string {
  return digestEncoded(canonicalJson(value) ?? 'undefined');
}

function digestEncoded(encoded: string): string {
  const cached = DIGEST_CACHE.get(encoded);
  if (cached !== undefined) return cached;
  const hash = createHash('sha256').update(encoded).digest('hex');
  if (DIGEST_CACHE.size >= DIGEST_CACHE_LIMIT) {
    // Evict oldest 25% in one sweep so steady-state scans stay warm.
    let drop = Math.floor(DIGEST_CACHE_LIMIT / 4);
    for (const key of DIGEST_CACHE.keys()) {
      DIGEST_CACHE.delete(key);
      if (--drop <= 0) break;
    }
  }
  DIGEST_CACHE.set(encoded, hash);
  return hash;
}

// Cache only key order, never object values: nested edits must be visible immediately.
const EVENT_KEY_CACHE = new Map<string, string[]>();
function eventFingerprint(event: EventCard, legacy: boolean): string {
  const keys = Object.keys(event).filter(key => key !== 'weight' && key !== 'updatedAt' && key !== 'formedTurn'
    && (legacy || (key !== 'quotes' && key !== 'quotesOrigin' && key !== 'sourceMessageIds' && key !== 'extractorVersion')));
  if (!keys.includes('temporal')) keys.push('temporal');
  const signature = JSON.stringify(keys);
  let sorted = EVENT_KEY_CACHE.get(signature);
  if (!sorted) {
    sorted = keys.sort((a, b) => a.localeCompare(b));
    if (EVENT_KEY_CACHE.size >= SORTED_KEYS_CACHE_LIMIT) EVENT_KEY_CACHE.clear();
    EVENT_KEY_CACHE.set(signature, sorted);
  }
  const temporal = topicTemporal(event);
  const record = event as unknown as Record<string, unknown>;
  let encoded = '{';
  let written = false;
  for (const key of sorted) {
    const value = canonicalJson(key === 'temporal' ? temporal : record[key]);
    if (value === undefined) continue;
    if (written) encoded += ',';
    encoded += `${JSON.stringify(key)}:${value}`;
    written = true;
  }
  return digestEncoded(`${encoded}}`);
}

/** Adoption and retrieval bookkeeping never change semantic identity. */
export function legacyMemoryTopicEventFingerprint(event: EventCard): string {
  return eventFingerprint(event, true);
}

/** Only fields consumed by topic projection/organization participate in the fingerprint. */
export function memoryTopicEventFingerprint(event: EventCard): string {
  return eventFingerprint(event, false);
}

/** Legacy fingerprint equivalents accepted during seamless upgrade migration without rescanning history. */
export function legacyMemoryTopicEventFingerprints(event: EventCard): string[] {
  const legacy = legacyMemoryTopicEventFingerprint(event);
  const candidates = [legacy];
  if (event.quotes.length > 0 || event.quotesOrigin !== undefined) {
    const { quotesOrigin: _origin, ...withoutOrigin } = event;
    candidates.push(legacyMemoryTopicEventFingerprint({ ...withoutOrigin, quotes: [] }));
  }
  return unique(candidates);
}

/** An event-specific V2 watermark takes precedence over its legacy baseline. */
export function isEventWatermarkSatisfied(event: EventCard, watermark: Record<string, string> = {}, projected: Record<string, string> = {}): boolean {
  const stored = watermark[`event:${event.id}`] ?? projected[event.id];
  return stored !== undefined && (stored === memoryTopicEventFingerprint(event) || legacyMemoryTopicEventFingerprints(event).includes(stored));
}

function topicTemporal(event: EventCard): EventCard['temporal'] {
  // These Graph references are a derived index, never topic evidence.
  const { participantNodeIds: _nodes, ...temporal } = normalizeEventTemporal(event.temporal);
  return temporal;
}

const visible = (event: EventCard): boolean => event.status === 'active' || event.status === 'superseded';
const unique = (ids: readonly string[]): string[] => [...new Set(ids)];
const bounded = (value: string, size: number): string => [...value].slice(0, size).join('');

const SECTION_TITLES: Record<MemoryTopicOverviewKind, string> = {
  history: '发展脉络', decision: '关键设计决策', change: '重要变化', 'open-question': '尚未解决的问题', scope: '主题范围', experience: '经验',
};
/** One display-label rule for model routing and the book view. */
export function memoryTopicSectionTitle(part: MemoryTopicOverview): string {
  return part.title?.trim() || SECTION_TITLES[part.kind] || '主题概览';
}
export const normalizeMemoryTopicLabel = (value: string): string => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** New prose may attach to a directory section, never create one by itself. */
export function memoryTopicOverviewMatchesSection(part: MemoryTopicOverview, titles: readonly string[]): boolean {
  const display = normalizeMemoryTopicLabel(memoryTopicSectionTitle(part));
  return titles.some((title) => normalizeMemoryTopicLabel(title) === display);
}

/** Legacy evidence provides known memberships; explicit memberships never
 * depend on whether a summary still cites the Event. */
export function memoryTopicMembershipSections(topic: Pick<MemoryTopic, 'overview' | 'sections'>): MemoryTopicSection[] {
  if (topic.sections !== undefined) return structuredClone(topic.sections);
  const sections = new Map<string, MemoryTopicSection>();
  for (const part of topic.overview) {
    const title = memoryTopicSectionTitle(part);
    const key = normalizeMemoryTopicLabel(title);
    const section = sections.get(key) ?? { title, sourceEventIds: [] };
    section.sourceEventIds = unique([...section.sourceEventIds, ...part.sourceEventIds]);
    sections.set(key, section);
  }
  return [...sections.values()];
}

export function memoryTopicSectionContent(topic: Pick<MemoryTopic, 'sourceEventIds' | 'sections' | 'overview'>) {
  const members = new Set(topic.sourceEventIds);
  const sections = memoryTopicMembershipSections(topic).map(section => ({
    ...section, sourceEventIds: section.sourceEventIds.filter(id => members.has(id)),
  })).filter(section => section.sourceEventIds.length > 0);
  const labels = new Set(sections.map(section => normalizeMemoryTopicLabel(section.title)));
  const overview = topic.overview.filter(part => labels.has(normalizeMemoryTopicLabel(memoryTopicSectionTitle(part))));
  return { sections, overview };
}

export function pruneGhostTopicMemberships(state: MemoryTopicState): boolean {
  if (state.sectionMembershipVersion !== 1) return false;
  const activeTopics = state.topics.filter((topic) => !topic.invalidated);
  const sectionOwners = new Map<string, Set<string>>();
  for (const topic of activeTopics) {
    for (const section of memoryTopicMembershipSections(topic)) {
      for (const eventId of section.sourceEventIds) {
        let owners = sectionOwners.get(eventId);
        if (!owners) { owners = new Set(); sectionOwners.set(eventId, owners); }
        owners.add(topic.id);
      }
    }
  }
  let changed = false;
  const emptyTopicIds = new Set<string>();
  for (const topic of activeTopics) {
    const localAssigned = new Set(memoryTopicMembershipSections(topic).flatMap((section) => section.sourceEventIds));
    const localCited = new Set(topic.overview.flatMap((part) => part.sourceEventIds));
    const pendingBackfill = state.sectionBackfill?.[topic.id];
    const removed: string[] = [];
    const kept = topic.sourceEventIds.filter((eventId) => {
      if (localAssigned.has(eventId) || localCited.has(eventId) || pendingBackfill?.[eventId] !== undefined) return true;
      const owners = sectionOwners.get(eventId);
      const ownedElsewhere = Boolean(owners && [...owners].some((ownerId) => ownerId !== topic.id));
      if (ownedElsewhere) { removed.push(eventId); return false; }
      return true;
    });
    if (!removed.length) continue;
    changed = true;
    topic.sourceEventIds = kept;
    for (const eventId of removed) {
      delete topic.sourceVersions[eventId];
      if (topic.dependencyVersions) delete topic.dependencyVersions[eventId];
      if (state.sectionBackfill?.[topic.id]) delete state.sectionBackfill[topic.id]![eventId];
    }
    if (state.sectionBackfill?.[topic.id] && !Object.keys(state.sectionBackfill[topic.id]!).length) delete state.sectionBackfill[topic.id];
    if (kept.length === 0) emptyTopicIds.add(topic.id);
  }
  if (emptyTopicIds.size) {
    state.topics = state.topics.filter((topic) => !emptyTopicIds.has(topic.id));
    if (state.sectionBackfill) {
      for (const topicId of emptyTopicIds) delete state.sectionBackfill[topicId];
    }
  }
  return changed;
}

function sourceVersions(sources: ReadonlyMap<string, EventCard>): ReadonlyMap<string, string> {
  return new Map([...sources].map(([id, event]) => [id, memoryTopicEventFingerprint(event)]));
}

function versionMatches(stored: string | undefined, current: string | undefined, event: EventCard | undefined): boolean {
  if (!stored || !current) return false;
  if (stored === current) return true;
  return event ? legacyMemoryTopicEventFingerprints(event).includes(stored) : false;
}

function jobInputsCurrent(job: TopicProjectionJob, versions: ReadonlyMap<string, string>): boolean {
  return job.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION
    && Object.entries({ ...job.sourceVersions, ...job.dependencyVersions }).every(([id, version]) =>
    versions.get(id) === version);
}

function isTerminalTopicFailure(job: TopicProjectionJob): boolean {
  return job.status === 'failed' && (job.attempts >= TOPIC_MAX_ATTEMPTS || job.nextRetryAt === null);
}

/** Current fault/work classification, independent of frozen Bootstrap history. */
export function memoryTopicUnfinishedJobEventIds(job: TopicProjectionJob, state: MemoryTopicState,
  versions: ReadonlyMap<string, string>): string[] {
  if (job.superseded || job.status === 'completed' || !jobInputsCurrent(job, versions)) return [];
  return job.sourceEventIds.filter((id) => versions.has(id) && job.sourceVersions[id] === versions.get(id)
    && (job.sectionBackfillTopicId
      ? state.sectionBackfill?.[job.sectionBackfillTopicId]?.[id] === versions.get(id)
      : state.projectedVersions[id] !== versions.get(id)));
}

function topicView(topic: StoredMemoryTopic, events: ReadonlyMap<string, EventCard>, versions: ReadonlyMap<string, string>): MemoryTopic | null {
  const ids = topic.sourceEventIds.filter((id) => events.has(id));
  if (ids.length === 0) return null;
  const valid = !topic.invalidated && topic.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION
    && ids.length === topic.sourceEventIds.length
    && Object.entries(topic.sourceVersions).every(([id, version]) => versionMatches(version, versions.get(id), events.get(id)))
    && Object.entries(topic.dependencyVersions ?? topic.sourceVersions).every(([id, version]) =>
      versionMatches(version, versions.get(id), events.get(id)));
  const { sections, overview } = valid ? memoryTopicSectionContent(topic) : { sections: [], overview: [] };
  const summarized = new Set(overview.flatMap((part) => part.sourceEventIds));
  return {
    id: topic.id,
    title: valid ? topic.title : '待更新记忆主题',
    description: valid ? topic.description : '概览等待重新整理，请查看关联事件。',
    sourceEventIds: ids,
    overview: structuredClone(overview),
    sections,
    ...(valid && topic.sectionAliases ? { sectionAliases: structuredClone(topic.sectionAliases) } : {}),
    createdAt: topic.createdAt,
    updatedAt: topic.updatedAt,
    coverage: { totalEvents: ids.length, summarizedEvents: summarized.size, omittedEvents: ids.length - summarized.size },
    ...(!valid ? { isFallback: true } : {}),
  };
}

function compactEvent(event: EventCard): EventCard {
  const full = { ...structuredClone(event), temporal: structuredClone(topicTemporal(event)), quotes: [], sourceMessageIds: [] };
  if (JSON.stringify(full).length <= 10_000) return full;
  const temporal = structuredClone(topicTemporal(event));
  for (const [key, value] of Object.entries(temporal)) {
    if (typeof value === 'string') (temporal as Record<string, unknown>)[key] = bounded(value, key === 'originalText' ? 200 : 120);
    if (Array.isArray(value)) (temporal as Record<string, unknown>)[key] = value.slice(0, 12).map((item) => bounded(String(item), 120));
  }
  return { ...structuredClone(event), title: bounded(event.title, 120), summary: bounded(event.summary, 800),
    tags: event.tags.slice(0, 4).map((tag) => bounded(tag, 40)), quotes: [], sourceMessageIds: [], temporal };
}

/** A rebuildable directory: all writes are invoked inside the owner's transaction. */
export class MemoryTopicDirectory {
  private state: MemoryTopicState = { topics: [], jobs: [], projectedVersions: {} };
  private stateRevision = 0;

  /** Monotonic revision incremented only when internal topic state actually changes. */
  get revision(): number {
    return this.stateRevision;
  }

  /** Internal read-only view for Store internals without cloning multi-MB state. */
  peekState(): MemoryTopicState {
    return this.state;
  }

  dreaming(command: DreamingCommand, events: readonly EventCard[], now: string): DreamingRun {
    const result = updateDreaming(this.state, events, command, now);
    this.stateRevision++;
    return result;
  }

  saveMemoryDreamingRun(run: DreamingRun): void {
    this.state.dreaming = run;
    pruneSettledDreamingRun(this.state.dreaming);
    this.stateRevision++;
  }

  seedDreamingWatermarkFromProjectedVersions(): number {
    const missing = Object.entries(this.state.projectedVersions).filter(([id]) => this.state.dreamingWatermark?.[`event:${id}`] === undefined);
    if (!missing.length) return 0;
    const watermark = (this.state.dreamingWatermark ??= {});
    for (const [id, version] of missing) watermark[`event:${id}`] = version;
    this.stateRevision++;
    return missing.length;
  }

  advanceDreamingWatermark(run: DreamingRun, events: readonly EventCard[], eventIds: readonly string[]): number {
    if (!eventIds.length) return 0;
    const visibleEvents = events.filter(visible);
    const byId = new Map(visibleEvents.map((event) => [event.id, event]));
    const watermark = (this.state.dreamingWatermark ??= {});
    const discovery = (run.discoveryVersions ??= {});
    let advanced = 0;
    for (const rawId of eventIds) {
      const trimmed = typeof rawId === 'string' ? rawId.trim().replace(/^\[|\]$/g, '') : '';
      if (!trimmed) continue;
      let event = byId.get(trimmed);
      if (!event && trimmed.length >= 8) {
        const matches = visibleEvents.filter((candidate) => candidate.id.startsWith(trimmed));
        if (matches.length === 1) event = matches[0];
      }
      if (!event) continue;
      const key = `event:${event.id}`;
      const fp = memoryTopicEventFingerprint(event);
      if (watermark[key] !== fp || discovery[key] !== undefined) {
        watermark[key] = fp;
        delete discovery[key];
        advanced++;
      }
    }
    if (advanced > 0) {
      this.state.dreaming = run;
      this.stateRevision++;
    }
    return advanced;
  }

  recordDreamingSnapshot(record: DreamingEventRollbackRecord): void {
    const list = (this.state.dreamingSnapshots ??= []);
    list.push(structuredClone(record));
    const maxRuns = 10;
    const maxRecords = 300;
    const runOrder: string[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const runId = list[i]!.runId;
      if (!runOrder.includes(runId)) runOrder.push(runId);
    }
    const keepRuns = new Set(runOrder.slice(0, maxRuns));
    const filtered = list.filter(item => keepRuns.has(item.runId));
    this.state.dreamingSnapshots = filtered.length > maxRecords ? filtered.slice(-maxRecords) : filtered;
    this.stateRevision++;
  }

  listDreamingSnapshots(runId?: string): DreamingEventRollbackRecord[] {
    const list = this.state.dreamingSnapshots ?? [];
    return structuredClone(runId ? list.filter(item => item.runId === runId) : list);
  }

  markDreamingSnapshotReverted(runId: string, changeIds: readonly string[], now: string): void {
    const set = new Set(changeIds);
    for (const record of this.state.dreamingSnapshots ?? []) {
      if (record.runId === runId && set.has(record.changeId) && !record.revertedAt) {
        record.revertedAt = now;
      }
    }
    if (this.state.dreaming?.id === runId && this.state.dreaming.changes?.items) {
      for (const item of this.state.dreaming.changes.items) {
        if (item.changeId && set.has(item.changeId)) {
          item.revertedAt = now;
          item.canRevert = false;
        }
      }
    }
    this.stateRevision++;
  }

  reconcileDreamingEvents(events: readonly EventCard[], affected: ReadonlySet<string>, redirects: ReadonlyMap<string, string>, now: string): void {
    const versions = sourceVersions(new Map(events.filter(visible).map(event => [event.id, event])));
    const needsOverview = new Set<string>();
    for (const topic of this.state.topics) {
      if (topic.invalidated || ![...topic.sourceEventIds, ...Object.keys(topic.dependencyVersions ?? {})].some(id => affected.has(id))) continue;
      const retained = (ids: string[]) => unique(ids.map(id => redirects.get(id) ?? id).filter(id => versions.has(id)));
      topic.sourceEventIds = retained(topic.sourceEventIds);
      topic.sections = memoryTopicMembershipSections(topic).map(section => ({ ...section, sourceEventIds: retained(section.sourceEventIds) }));
      topic.overview = topic.overview.filter(part => {
        if (part.sourceEventIds.every(id => !affected.has(id))) return true;
        for (const id of retained(part.sourceEventIds)) needsOverview.add(id);
        return false;
      });
      Object.assign(topic, memoryTopicSectionContent(topic));
      topic.sourceVersions = Object.fromEntries(topic.sourceEventIds.map(id => [id, versions.get(id)!]));
      topic.dependencyVersions = Object.fromEntries(retained(Object.keys(topic.dependencyVersions ?? {})).map(id => [id, versions.get(id)!]));
      topic.updatedAt = now;
    }
    const assigned = new Set(this.state.topics.filter(topic => !topic.invalidated).flatMap(topic => topic.sourceEventIds));
    for (const id of affected) {
      const version = versions.get(id);
      if (version && assigned.has(id) && this.state.projectedVersions[id] && !needsOverview.has(id)) this.state.projectedVersions[id] = version;
      else delete this.state.projectedVersions[id];
    }
    // A dropped paragraph may also have surviving citations that were not
    // edited. Requeue those sources without invalidating the whole chapter.
    for (const id of needsOverview) delete this.state.projectedVersions[id];
    pruneGhostTopicMemberships(this.state);
    this.state.topics = this.state.topics.filter(topic => topic.sourceEventIds.length > 0);
    this.stateRevision++;
  }

  restore(state?: MemoryTopicState): void {
    this.state = state ? structuredClone(state) : { topics: [], jobs: [], projectedVersions: {} };
    if (this.state.dreaming) pruneSettledDreamingRun(this.state.dreaming);
    for (const topic of this.state.topics) if (topic.sections === undefined) {
      topic.sections = memoryTopicMembershipSections(topic);
    }
    // Older prerelease snapshots already cleared their projected ledger on
    // invalidation. Conservatively budget that backlog rather than paying it
    // again as unlimited incremental work after an upgrade/restart.
    if (state && state.rebuildVersions === undefined && state.topics.some((topic) => topic.invalidated)) {
      this.state.rebuildVersions = Object.fromEntries(state.topics.filter((topic) => topic.invalidated)
        .flatMap((topic) => Object.entries(topic.sourceVersions)
          .filter(([id, version]) => state.projectedVersions[id] !== version)));
    }
    pruneGhostTopicMemberships(this.state);
    this.stateRevision++;
  }

  snapshot(events?: readonly EventCard[]): MemoryTopicState {
    if (!events) return structuredClone(this.state);
    const directory = new MemoryTopicDirectory();
    directory.restore(this.state);
    directory.synchronize(events, new Date().toISOString());
    return directory.snapshot();
  }

  list(events: readonly EventCard[]): MemoryTopic[] {
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    const topics = this.state.topics.flatMap((topic) => topicView(topic, sources, versions) ?? []);
    const assigned = new Set(topics.flatMap((topic) => topic.sourceEventIds));
    for (const event of sources.values()) if (!assigned.has(event.id)) topics.push({
      id: `fallback:${event.id}`, title: previewMemoryTitle(event.title, 120),
      description: '尚未归入主题，查看事件获得详情。', sourceEventIds: [event.id], overview: [],
      createdAt: event.createdAt, updatedAt: event.createdAt, isFallback: true,
      coverage: { totalEvents: 1, summarizedEvents: 0, omittedEvents: 1 },
    });
    return topics.sort((a, b) => a.id.localeCompare(b.id));
  }

  jobs(): TopicProjectionJob[] {
    // Internal model inputs are never an admin/read surface for memory content.
    return structuredClone(this.state.jobs.map((job) => ({ ...job, context: null })));
  }

  renewLease(id: string, attempts: number, claimedAt: string, until: string | null): boolean {
    const job = this.state.jobs.find((job) => job.id === id);
    if (!job || job.status !== 'running' || job.attempts !== attempts || job.updatedAt !== claimedAt) return false;
    if (job.leaseUntil !== until) {
      job.leaseUntil = until;
      this.stateRevision++;
    }
    return true;
  }

  bootstrap(): TopicBootstrapState | null {
    return this.state.bootstrap ? structuredClone(this.state.bootstrap) : null;
  }

  needsInitialization(): boolean {
    return this.state.bootstrap?.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
      || this.state.sectionMembershipVersion !== 1
      || (this.state.recoveryVersion ?? 0) < TOPIC_RECOVERY_VERSION;
  }

  initializeBootstrap(events: readonly EventCard[], now: string): void {
    this.synchronize(events, now);
    if (this.state.sectionMembershipVersion !== 1) {
      // Keep the prose generation and its success ledger. Repair missing
      // chapter relations separately so already-completed history stays valid.
      const versions = sourceVersions(new Map(events.filter(visible).map((event) => [event.id, event])));
      const missing: Record<string, Record<string, string>> = {};
      for (const topic of this.state.topics.filter((topic) => !topic.invalidated)) {
        const assigned = new Set(memoryTopicMembershipSections(topic).flatMap((section) => section.sourceEventIds));
        const ids = topic.sourceEventIds.filter((id) => !assigned.has(id) && versions.has(id)
          && this.state.projectedVersions[id] === versions.get(id));
        if (ids.length) missing[topic.id] = Object.fromEntries(ids.map((id) => [id, versions.get(id)!]));
      }
      this.state.sectionBackfill = missing;
      this.state.sectionMembershipVersion = 1;
      this.stateRevision++;
    }
    this.recoverFailures(events, now);
    if (this.state.bootstrap?.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION) return;
    this.state.bootstrap = { projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION,
      sourceVersions: Object.fromEntries(sourceVersions(new Map(events.filter(visible).map((event) => [event.id, event])))),
      status: 'pending', startedAt: now, completedAt: null, failedEvents: 0 };
    this.stateRevision++;
    this.synchronize(events, now);
  }

  private recoverFailures(events: readonly EventCard[], now: string): void {
    const previousVersion = this.state.recoveryVersion ?? 0;
    if (previousVersion >= TOPIC_RECOVERY_VERSION) return;
    // initializeBootstrap is committed in the owner's mutation transaction.
    // Persist even when no failures exist: failures created by this version
    // never acquire an extra cycle merely because the process restarts.
    this.state.recoveryVersion = TOPIC_RECOVERY_VERSION;
    this.stateRevision++;
    const versions = sourceVersions(new Map(events.filter(visible).map((event) => [event.id, event])));
    for (const previous of [...this.state.jobs]) {
      if (previous.superseded || !isTerminalTopicFailure(previous)
        || previous.nextRetryAt !== null || !jobInputsCurrent(previous, versions)) continue;
      // Recover only the changed overview/budget paths and the original
      // pre-diagnostics Issue #119 signature, preserving unrelated budgets.
      const diagnostic = safeTopicDiagnostics(previous.diagnostics);
      const legacyOverviewFailure = previousVersion < 2 && (!!previous.overviewRepairRequirements?.length
        || diagnostic?.category === 'provider-failed'
        || ((diagnostic?.category === 'validation-failed' || diagnostic?.category === 'schema-invalid')
          && (diagnostic.reason.startsWith('overview.text ')
            || diagnostic.reason === 'Topic retry must replace invalid overview without removing entries.'))
        || previous.lastError === 'invalid-output'
        || /^(?:validation-failed|schema-invalid): (?:overview\.text |Topic retry must replace invalid overview)/.test(previous.lastError ?? ''));
      const removedSectionFailure = (diagnostic?.category === 'validation-failed' && diagnostic.reason === LEGACY_TOPIC_OVERVIEW_SECTION_ERROR)
        || previous.lastError === `validation-failed: ${LEGACY_TOPIC_OVERVIEW_SECTION_ERROR}`;
      if (!legacyOverviewFailure && !removedSectionFailure) continue;
      const work = memoryTopicUnfinishedJobEventIds(previous, this.state, versions);
      if (!work.length) continue;
      // Other queued/leased/retrying jobs own their work already. Overlapping
      // terminal history must not suppress recovery or duplicate those calls.
      const ids = work.filter((id) => !this.state.jobs.some((job) => job.id !== previous.id && !job.superseded
        && jobInputsCurrent(job, versions) && job.sectionBackfillTopicId === previous.sectionBackfillTopicId
        && job.sourceVersions[id] === versions.get(id)
        && (job.status === 'pending' || job.status === 'running'
          || (job.status === 'failed' && job.attempts < TOPIC_MAX_ATTEMPTS && job.nextRetryAt !== null))));
      if (!ids.length) {
        previous.superseded = true;
        previous.updatedAt = now;
        continue;
      }
      this.requeue(previous, ids, versions, now);
    }
    this.synchronize(events, now);
  }

  synchronize(events: readonly EventCard[], now: string): ReadonlyMap<string, string> {
    let changed = false;
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    // Compute legacy fingerprints lazily only when a stored hash actually differs
    // from the current fingerprint — avoiding 2x extra SHA-256 passes over every
    // unchanged Event on every mutation.
    const legacyLookup = new Map<string, Set<string>>();
    const matchesLegacy = (id: string, stored: string): boolean => {
      let candidates = legacyLookup.get(id);
      if (candidates === undefined) {
        const event = sources.get(id);
        candidates = event ? new Set(legacyMemoryTopicEventFingerprints(event)) : new Set();
        legacyLookup.set(id, candidates);
      }
      return candidates.has(stored);
    };
    const migrateVersionMap = (map: Record<string, string> | undefined): void => {
      if (!map) return;
      for (const [id, stored] of Object.entries(map)) {
        const current = versions.get(id);
        if (current && stored !== current && matchesLegacy(id, stored)) {
          map[id] = current;
          changed = true;
        }
      }
    };
    migrateVersionMap(this.state.projectedVersions);
    migrateVersionMap(this.state.rebuildVersions);
    migrateVersionMap(this.state.bootstrap?.sourceVersions);
    for (const pending of Object.values(this.state.sectionBackfill ?? {})) migrateVersionMap(pending);
    if (this.state.dreamingWatermark) {
      for (const [id, current] of versions) {
        const key = `event:${id}`;
        const stored = this.state.dreamingWatermark[key];
        if (stored && stored !== current && matchesLegacy(id, stored)) {
          this.state.dreamingWatermark[key] = current;
          changed = true;
        }
      }
    }
    for (const topic of this.state.topics) {
      migrateVersionMap(topic.sourceVersions);
      migrateVersionMap(topic.dependencyVersions);
    }
    for (const job of this.state.jobs) {
      migrateVersionMap(job.sourceVersions);
      migrateVersionMap(job.dependencyVersions);
    }
    if ((this.state.bootstrap && this.state.bootstrap.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION)
      || this.state.topics.some((topic) => topic.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION)
      || this.state.jobs.some((job) => job.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION)) {
      // V2 already established broad chapters. Rebuild only their section prose
      // under V3, preserving fresh chapter identities and member order. V1 and
      // mixed/unknown generations still retire their fragmented derived tree.
      const fromV2 = (!this.state.bootstrap || this.state.bootstrap.projectorVersion === 2)
        && this.state.topics.every((topic) => topic.projectorVersion === 2)
        && this.state.jobs.every((job) => job.projectorVersion === 2);
      const chapters = fromV2 ? this.state.topics.filter((topic) => !topic.invalidated
        && topic.title.trim() && topic.description.trim()
        && topic.sourceEventIds.length > 0
        && topic.sourceEventIds.every((id) => sources.has(id) && topic.sourceVersions[id] === versions.get(id))
        && Object.entries(topic.dependencyVersions ?? topic.sourceVersions).every(([id, version]) => versions.get(id) === version))
        .map((topic) => ({ ...topic, overview: [], sections: [], projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION, updatedAt: now })) : [];
      // Writer-open Bootstrap freezes visible inputs again. No old projected
      // success or retry context can bypass its durable database-wide budget.
      this.state = { topics: chapters, jobs: [], projectedVersions: {} };
      changed = true;
    }
    for (const topic of this.state.topics) {
      if (topic.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
        || Object.entries(topic.dependencyVersions ?? topic.sourceVersions).some(([id, version]) => versions.get(id) !== version)) {
        // Clear cached language itself, not only its evidence pointers.
        topic.invalidated = true;
        delete topic.dreamingManaged;
        topic.title = '';
        topic.description = '';
        topic.overview = [];
        topic.sections = [];
        for (const id of topic.sourceEventIds) if (sources.has(id)) {
          const version = versions.get(id)!;
          // Only genuinely changed/new versions bypass the historical allowance.
          // Keep this ledger separate from the immutable writer-open Bootstrap.
          if (topic.sourceVersions[id] === version && this.state.projectedVersions[id] === version) {
            (this.state.rebuildVersions ??= {})[id] = version;
          }
          delete this.state.projectedVersions[id];
        }
        // Record the invalidation once. A later successful batch must not be
        // dirtied again merely because this old, redacted topic still exists.
        topic.sourceVersions = Object.fromEntries(topic.sourceEventIds.filter((id) => sources.has(id))
          .map((id) => [id, versions.get(id)!]));
        topic.dependencyVersions = Object.fromEntries(unique([...Object.keys(topic.dependencyVersions ?? {}),
          ...topic.sourceEventIds]).filter((id) => sources.has(id)).map((id) => [id, versions.get(id)!]));
        topic.projectorVersion = MEMORY_TOPIC_PROJECTOR_VERSION;
        changed = true;
      }
    }
    if (pruneGhostTopicMemberships(this.state)) changed = true;
    for (const job of this.state.jobs) if (job.status !== 'completed' && !job.superseded
      && !jobInputsCurrent(job, versions)) {
      job.status = 'failed'; job.context = null; job.nextRetryAt = null; job.leaseUntil = null;
      job.superseded = true;
      job.lastError = 'source-changed'; job.updatedAt = now;
      job.diagnostics = safeTopicDiagnostics({ ...job.diagnostics, category: 'source-changed',
        reason: 'source version changed; stale result rejected', eventCount: job.sourceEventIds.length, attempt: job.attempts });
      changed = true;
    }
    const finished = this.state.jobs.filter((job) => job.status === 'completed'
      || (job.status === 'failed' && job.nextRetryAt === null));
    // A failed current input version is also the durable retry ledger. It
    // must outlive the bounded display history, or old failures become new
    // payable work again. Changed dependencies are superseded above.
    const retain = new Set([...finished.slice(-64), ...finished.filter((job) =>
      !job.superseded && isTerminalTopicFailure(job))]
      .map((job) => job.id));
    const filteredJobs = this.state.jobs.filter((job) => !finished.includes(job) || retain.has(job.id));
    if (filteredJobs.length !== this.state.jobs.length) {
      this.state.jobs = filteredJobs;
      changed = true;
    }
    for (const [id, version] of Object.entries(this.state.rebuildVersions ?? {})) {
      if (versions.get(id) !== version || this.state.projectedVersions[id] === version) {
        delete this.state.rebuildVersions![id];
        changed = true;
      }
    }
    for (const [topicId, pending] of Object.entries(this.state.sectionBackfill ?? {})) {
      const topic = this.state.topics.find((topic) => topic.id === topicId && !topic.invalidated);
      const assigned = new Set(topic ? memoryTopicMembershipSections(topic).flatMap((section) => section.sourceEventIds) : []);
      for (const [id, version] of Object.entries(pending)) if (!topic || !topic.sourceEventIds.includes(id)
        || versions.get(id) !== version || assigned.has(id)) {
        delete pending[id];
        changed = true;
      }
      if (!Object.keys(pending).length) {
        delete this.state.sectionBackfill![topicId];
        changed = true;
      }
    }
    for (const job of this.state.jobs) if (job.status === 'failed' && !job.superseded
      && jobInputsCurrent(job, versions) && !memoryTopicUnfinishedJobEventIds(job, this.state, versions).length) {
      // Keep the original failure as history; never pretend it succeeded.
      job.superseded = true; job.context = null; job.nextRetryAt = null; job.leaseUntil = null; job.updatedAt = now;
      changed = true;
    }
    const bootstrap = this.state.bootstrap;
    if (bootstrap && bootstrap.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION) {
      const outstanding = Object.entries(bootstrap.sourceVersions).filter(([id, version]) =>
        versions.get(id) === version && this.state.projectedVersions[id] !== version);
      const nextFailed = outstanding.filter(([id, version]) => this.state.jobs.some((job) =>
        !job.superseded && job.sectionBackfillTopicId === undefined && isTerminalTopicFailure(job)
        && job.sourceVersions[id] === version && jobInputsCurrent(job, versions))).length;
      if (bootstrap.failedEvents !== nextFailed) {
        bootstrap.failedEvents = nextFailed;
        changed = true;
      }
      if (outstanding.length === 0) {
        if (bootstrap.status !== 'completed') {
          bootstrap.completedAt = now;
          bootstrap.status = 'completed';
          changed = true;
        }
      } else {
        if (bootstrap.completedAt !== null) {
          bootstrap.completedAt = null;
          changed = true;
        }
        const nextStatus = outstanding.length === bootstrap.failedEvents ? 'failed'
          : (bootstrap.status === 'completed' || bootstrap.status === 'failed') ? 'running' : bootstrap.status;
        if (bootstrap.status !== nextStatus) {
          bootstrap.status = nextStatus;
          changed = true;
        }
      }
    }
    if (changed) this.stateRevision++;
    return versions;
  }

  recover(now: string): void {
    let changed = false;
    for (const job of this.state.jobs) if (job.status === 'running'
      && Date.parse(job.leaseUntil ?? job.updatedAt) <= Date.parse(now)) {
      job.diagnostics = safeTopicDiagnostics({ category: 'timeout', reason: 'topic projection lease expired',
        eventCount: job.sourceEventIds.length, candidateTopicCount: job.context?.existingTopics.length,
        attempt: job.attempts, splitDepth: job.splitDepth ?? 0 });
      job.status = 'failed'; job.lastError = 'timeout'; job.context = null;
      job.nextRetryAt = job.attempts < TOPIC_MAX_ATTEMPTS ? now : null;
      job.leaseUntil = null;
      job.updatedAt = now;
      changed = true;
    }
    if (changed) this.stateRevision++;
  }

  private pendingWork(events: readonly EventCard[], versions = sourceVersions(new Map(events.filter(visible).map((event) => [event.id, event])))): Array<{ event: EventCard; sectionBackfillTopicId?: string }> {
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const dirtyIds = new Set(this.state.topics.filter((topic) => {
      return topic.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
        || Object.entries(topic.sourceVersions).some(([id, version]) => !versionMatches(version, versions.get(id), sources.get(id)))
        || Object.entries(topic.dependencyVersions ?? topic.sourceVersions).some(([id, version]) =>
          !versionMatches(version, versions.get(id), sources.get(id)));
    }).flatMap((topic) => topic.sourceEventIds));
    const blocked = (id: string, version: string, topicId?: string): boolean => this.state.jobs.some((job) =>
      !job.superseded && job.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION
      && job.sectionBackfillTopicId === topicId && job.sourceVersions[id] === version
      && jobInputsCurrent(job, versions)
      && (job.status === 'running' || job.status === 'pending' || job.status === 'failed'));
    return events.filter(visible).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).flatMap((event) => {
      const version = versions.get(event.id)!;
      const work: Array<{ event: EventCard; sectionBackfillTopicId?: string }> = [];
      if ((!versionMatches(this.state.projectedVersions[event.id], version, event) || dirtyIds.has(event.id)) && !blocked(event.id, version)) {
        work.push({ event });
      }
      // A retry ledger settles one chapter relation, never the entire Event.
      for (const [topicId, pending] of Object.entries(this.state.sectionBackfill ?? {})) {
        if (pending[event.id] === version && !blocked(event.id, version, topicId)) work.push({ event, sectionBackfillTopicId: topicId });
      }
      return work;
    });
  }

  private isBootstrap(id: string, version: string, sectionBackfillTopicId?: string): boolean {
    const bootstrap = this.state.bootstrap;
    return sectionBackfillTopicId !== undefined || this.state.rebuildVersions?.[id] === version
      || !bootstrap || bootstrap.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
      || (bootstrap.status !== 'completed' && bootstrap.sourceVersions[id] === version);
  }

  private matchesMode(ids: readonly string[], versions: ReadonlyMap<string, string>, mode: TopicProjectionMode, sectionBackfillTopicId?: string): boolean {
    return mode === 'all' || ids.some((id) => this.isBootstrap(id, versions.get(id)!, sectionBackfillTopicId) === (mode === 'bootstrap'));
  }

  private jobMatchesMode(job: TopicProjectionJob, versions: ReadonlyMap<string, string>, mode: TopicProjectionMode): boolean {
    // Use the immediately runnable lane for one user-authorized attempt. The
    // ordinary historical allowance still owns all subsequent automatic tries.
    return job.manualAttemptPending === true ? mode !== 'bootstrap'
      : this.matchesMode(job.sourceEventIds, versions, mode, job.sectionBackfillTopicId);
  }

  hasPending(events: readonly EventCard[], now: number, mode: TopicProjectionMode = 'all'): boolean {
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    return this.hasPendingWithVersions(events, versions, now, mode);
  }

  canFastAppendVisibleEvents(): boolean {
    return this.state.bootstrap?.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION
      && !this.dreamingReservesDirectory()
      && !this.state.jobs.some((job) => job.status === 'running')
      && this.state.topics.every((topic) => topic.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION)
      && this.state.jobs.every((job) => job.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION);
  }

  private dreamingReservesDirectory(): boolean {
    const run = this.state.dreaming;
    return !!run && (run.status === 'running' || run.status === 'pausing' || run.scope === 'directory' && run.status === 'paused');
  }

  private hasPendingWithVersions(events: readonly EventCard[], versions: ReadonlyMap<string, string>, now: number, mode: TopicProjectionMode): boolean {
    if (this.dreamingReservesDirectory()) return false;
    const running = this.state.jobs.find((job) => job.status === 'running');
    if (running) return Date.parse(running.leaseUntil ?? running.updatedAt) <= now
      || !jobInputsCurrent(running, versions);
    return this.pendingWork(events, versions).some(({ event, sectionBackfillTopicId }) => this.matchesMode([event.id], versions, mode, sectionBackfillTopicId)) || this.state.jobs.some((job) =>
      !job.superseded && job.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION && job.attempts < TOPIC_MAX_ATTEMPTS
      && ((job.status === 'pending' && (job.nextRetryAt === null || Date.parse(job.nextRetryAt) <= now)) || (job.status === 'failed'
        && job.nextRetryAt !== null && Date.parse(job.nextRetryAt) <= now))
      && jobInputsCurrent(job, versions) && this.jobMatchesMode(job, versions, mode));
  }

  /** Derived wake time, using exactly the claim eligibility rules, including work without a Job. */
  nextWakeTimes(events: readonly EventCard[], now: number, precomputedVersions?: ReadonlyMap<string, string>): { incremental: number | null; bootstrap: number | null } {
    const versions = precomputedVersions ?? sourceVersions(new Map(events.filter(visible).map((event) => [event.id, event])));
    const times = new Set([now]);
    for (const job of this.state.jobs) {
      const time = Date.parse(job.status === 'running' ? job.leaseUntil ?? job.updatedAt : job.nextRetryAt ?? '');
      if (Number.isFinite(time) && time > now) times.add(time);
    }
    const result: { incremental: number | null; bootstrap: number | null } = { incremental: null, bootstrap: null };
    for (const time of [...times].sort((a, b) => a - b)) {
      for (const mode of ['incremental', 'bootstrap'] as const) {
        if (result[mode] === null && this.hasPendingWithVersions(events, versions, time, mode)) result[mode] = time === now ? 0 : time;
      }
      if (result.incremental !== null && result.bootstrap !== null) break;
    }
    return result;
  }

  private assertDreamingClaim(claim: { id: string; owner: string; epoch: number }, now: string): void {
    const run = this.state.dreaming;
    if (!run || run.id !== claim.id || run.owner !== claim.owner || run.epoch !== claim.epoch
      || run.status !== 'running' || !run.leaseUntil || !(Date.parse(run.leaseUntil) > Date.parse(now))) {
      throw new TopicProjectionError('source-changed', 'Dreaming claim changed or expired; projection rejected.');
    }
  }

  claim(events: readonly EventCard[], now: string, mode: TopicProjectionMode = 'all', jobId?: string, claim?: { id: string; owner: string; epoch: number }): TopicProjectionContext | null {
    // Durable namespace-level arbitration, also checked inside the commit so
    // another process cannot claim work after the user starts Dreaming.
    if (claim) this.assertDreamingClaim(claim, now);
    else if (this.dreamingReservesDirectory()) return null;
    if (this.state.bootstrap?.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION) {
      throw new Error('Topic Bootstrap must be initialized at writer open before claiming work.');
    }
    this.synchronize(events, now);
    this.recover(now);
    // One in-flight model call per namespace avoids two summaries overwriting each other.
    if (this.state.jobs.some((job) => job.status === 'running')) return null;
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    const eligible = this.state.jobs.filter((job) => (!jobId || job.id === jobId) && !job.superseded && job.attempts < TOPIC_MAX_ATTEMPTS
      && ((job.status === 'pending' && (job.nextRetryAt === null || Date.parse(job.nextRetryAt) <= Date.parse(now))) || (job.status === 'failed' && job.nextRetryAt !== null
        && Date.parse(job.nextRetryAt) <= Date.parse(now)))
      && jobInputsCurrent(job, versions) && this.jobMatchesMode(job, versions, mode))
      .sort((a, b) => Number(b.manualAttemptPending === true) - Number(a.manualAttemptPending === true)
        || Number(this.isBootstrap(a.sourceEventIds[0]!, versions.get(a.sourceEventIds[0]!)!, a.sectionBackfillTopicId))
        - Number(this.isBootstrap(b.sourceEventIds[0]!, versions.get(b.sourceEventIds[0]!)!, b.sectionBackfillTopicId)))[0];
    let job = eligible;
    if (jobId && !job) return null;
    if (job && !job.manualAttemptPending && this.isBootstrap(job.sourceEventIds[0]!, versions.get(job.sourceEventIds[0]!)!, job.sectionBackfillTopicId)
      && mode === 'all' && this.pendingWork(events).some(({ event, sectionBackfillTopicId }) =>
        !this.isBootstrap(event.id, versions.get(event.id)!, sectionBackfillTopicId))) job = undefined;
    if (job?.status === 'failed') {
      // Each attempt owns a new id, so a delayed reply from an expired lease
      // cannot complete a later claimant's job.
      const previous = job;
      previous.nextRetryAt = null;
      previous.superseded = true;
      job = { ...structuredClone(previous), id: `tproj_${randomUUID()}`, status: 'pending',
        superseded: false,
        context: null, dependencyVersions: {}, candidateVersions: {}, topicIds: [],
        createdAt: now, updatedAt: now };
      this.state.jobs.push(job);
      delete job.dismissedAt;
    }
    if (!job) {
      const pending = this.pendingWork(events).filter(({ event, sectionBackfillTopicId }) =>
        this.matchesMode([event.id], versions, mode, sectionBackfillTopicId))
        .sort((a, b) => Number(this.isBootstrap(a.event.id, versions.get(a.event.id)!, a.sectionBackfillTopicId))
          - Number(this.isBootstrap(b.event.id, versions.get(b.event.id)!, b.sectionBackfillTopicId)));
      // Never mix a new incremental source into a historical budgeted batch.
      const first = pending[0];
      const backfillTopicId = first?.sectionBackfillTopicId;
      const sameKind = pending.filter(({ event, sectionBackfillTopicId }) => first
        && sectionBackfillTopicId === backfillTopicId
        && this.isBootstrap(event.id, versions.get(event.id)!, sectionBackfillTopicId)
          === this.isBootstrap(first.event.id, versions.get(first.event.id)!, backfillTopicId))
        .slice(0, TOPIC_BATCH_LIMIT).map(({ event }) => event);
      const batch: EventCard[] = [];
      let eventBudget = 16_000;
      for (const event of sameKind) {
        const cost = JSON.stringify(compactEvent(event)).length;
        if (cost > eventBudget) break;
        eventBudget -= cost; batch.push(event);
      }
      if (batch.length === 0) return null;
      job = { id: `tproj_${randomUUID()}`, sourceEventIds: batch.map(({ id }) => id),
        sourceVersions: Object.fromEntries(batch.map((event) => [event.id, versions.get(event.id)!])),
        dependencyVersions: {}, candidateVersions: {}, context: null,
        projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION, status: 'pending', attempts: 0, topicIds: [],
        leaseUntil: null,
        lastError: null, nextRetryAt: null, createdAt: now, updatedAt: now };
      if (backfillTopicId) job.sectionBackfillTopicId = backfillTopicId;
      this.state.jobs.push(job);
    }
    const batch = job.sourceEventIds.map((id) => sources.get(id)!);
    const batchIds = new Set(job.sourceEventIds);
    const query = batch.map(compactEvent).map((event) => `${event.title} ${event.summary} ${event.tags.join(' ')}`).join(' ');
    const eligibleTopics = this.list(events).filter((topic) => !topic.id.startsWith('fallback:'));
    const lexicalScores = new Map(bm25Rank(eligibleTopics, query, (topic) => weightedSearchTokens([
      [topic.title, 8], [topic.description, 2], [topic.sections?.map(section => section.title).join(' ') ?? '', 6],
      // Route broad chapters by bounded member hints as well. These hints
      // select candidates locally; they are never new factual model evidence.
      [topic.sourceEventIds.slice(0, 3).concat(topic.sourceEventIds.slice(-3))
        .flatMap((id) => { const event = sources.get(id); return event ? [bounded(event.title, 120), ...event.tags.slice(0, 4).map((tag) => bounded(tag, 40))] : []; }).join(' '), 4],
    ])).map(({ item, score }) => [item.id, score]));
    const overlap = (topic: MemoryTopic): number => topic.sourceEventIds.filter((id) => batchIds.has(id)).length;
    const hinted = new Set(job.hintTopicIds ?? []);
    const candidates = eligibleTopics.filter((topic) => !job.sectionBackfillTopicId || topic.id === job.sectionBackfillTopicId)
      .sort((a, b) => Number(hinted.has(b.id)) - Number(hinted.has(a.id))
      || overlap(b) - overlap(a)
      || (lexicalScores.get(b.id) ?? 0) - (lexicalScores.get(a.id) ?? 0)
      || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).slice(0, TOPIC_CANDIDATE_LIMIT);
    const existingTopics: TopicProjectionCandidate[] = [];
    // Conservative character budget remains bounded for CJK without a tokenizer dependency.
    let remaining = 30_000 - JSON.stringify(batch.map(compactEvent)).length;
    for (const topic of candidates) {
      const overview = job.sectionBackfillTopicId ? [] : topic.overview.slice(0, 4);
      const exposed = unique([...overview.flatMap((part) => part.sourceEventIds),
        ...topic.sourceEventIds.filter((id) => batchIds.has(id))]);
      const allTitles = topic.sections?.map(section => section.title) ?? [];
      let titleBudget = 4_000;
      const shownTitles = job.sectionBackfillTopicId ? allTitles.filter((title, index) => {
        const cost = JSON.stringify(title).length;
        if (index >= 120 || cost > titleBudget) return false;
        titleBudget -= cost; return true;
      }) : allTitles;
      const candidate = { id: topic.id,
        title: topic.isFallback ? '' : topic.title,
        description: topic.isFallback ? '' : topic.description,
        overview, sectionTitles: shownTitles,
        ...(shownTitles.length < allTitles.length ? { sectionTitlesOmitted: allTitles.length - shownTitles.length } : {}),
        sourceEventIds: exposed, totalSourceEvents: topic.sourceEventIds.length };
      const cost = JSON.stringify(candidate).length;
      if (cost > remaining) continue;
      remaining -= cost; existingTopics.push(candidate);
    }
    const shownIds = new Set(existingTopics.map((topic) => topic.id));
    const otherExistingTopics: TopicProjectionCatalogEntry[] = [];
    if (!job.sectionBackfillTopicId) {
      let catalogBudget = 6_000;
      for (const topic of eligibleTopics
        .filter((item) => !shownIds.has(item.id) && !item.isFallback)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))) {
        if (otherExistingTopics.length >= 200) break;
        const entry: TopicProjectionCatalogEntry = { id: topic.id, title: topic.title };
        const cost = JSON.stringify(entry).length + 1;
        if (cost > catalogBudget) break;
        catalogBudget -= cost;
        otherExistingTopics.push(entry);
      }
    }
    const truncatedEventIds = batch.filter((event) => {
      const compact = compactEvent(event);
      return compact.title !== event.title || compact.summary !== event.summary
        || JSON.stringify(compact.temporal) !== JSON.stringify(topicTemporal(event))
        || JSON.stringify(compact.tags) !== JSON.stringify(event.tags);
    }).map((event) => event.id);
    if (job.sectionBackfillTopicId && !existingTopics.some((topic) => topic.id === job.sectionBackfillTopicId)) {
      throw new Error('Section backfill chapter cannot fit the projection input budget.');
    }
    job.context = { jobId: job.id,
      events: batch.map(compactEvent), existingTopics, truncatedEventIds,
      ...(otherExistingTopics.length > 0 ? { otherExistingTopics } : {}),
      ...(job.sectionBackfillTopicId ? { sectionBackfillTopicId: job.sectionBackfillTopicId } : {}) };
    const storedById = new Map(this.state.topics.map((topic) => [topic.id, topic]));
    job.candidateVersions = Object.fromEntries(existingTopics.map((topic) => [topic.id, digest(storedById.get(topic.id))]));
    // Record only inputs actually exposed in this job's prompt so unrelated topics never cascade-invalidate each other.
    const dependencyIds = unique([...job.sourceEventIds, ...existingTopics.flatMap((topic) =>
      topic.sourceEventIds.filter((id) => sources.has(id)))]);
    job.dependencyVersions = Object.fromEntries(dependencyIds.map((id) => [id, versions.get(id)!]));
    job.diagnostics = undefined;
    delete job.manualAttemptPending;
    job.status = 'running'; job.attempts += 1; job.lastError = null; job.nextRetryAt = null; job.updatedAt = now;
    if (this.state.bootstrap.status === 'pending' && this.matchesMode(job.sourceEventIds, versions, 'bootstrap', job.sectionBackfillTopicId)) {
      this.state.bootstrap.status = 'running';
    }
    job.leaseUntil = new Date(Date.parse(now) + TOPIC_LEASE_MS).toISOString();
    this.stateRevision++;
    return structuredClone(job.context);
  }

  complete(id: string, result: TopicProjectionResult, events: readonly EventCard[], now: string, claim?: { id: string; owner: string; epoch: number }): { topicIds: string[] } {
    if (claim) this.assertDreamingClaim(claim, now);
    const job = this.requireJob(id);
    if (job.status === 'completed') return { topicIds: [...job.topicIds] };
    if (job.status !== 'running' || !job.context) throw new Error(`Topic projection ${id} is not running`);
    if (!claim && this.dreamingReservesDirectory() && !this.state.dreaming?.waitingForProjection) {
      throw new TopicProjectionError('source-changed', 'Dreaming owns the directory; late projection result rejected.');
    }
    if (Date.parse(job.leaseUntil ?? job.updatedAt) <= Date.parse(now)) throw new TopicProjectionError('source-changed', 'Topic projection lease expired; stale result rejected.');
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    if (!jobInputsCurrent(job, versions)
      || Object.entries(job.candidateVersions).some(([topicId, version]) =>
        digest(this.state.topics.find((topic) => topic.id === topicId)) !== version)) {
      throw new TopicProjectionError('source-changed', 'Topic projection source version changed; stale result rejected.');
    }
    if (!Array.isArray(result?.topics) || result.topics.length < 1 || result.topics.length > 12) throw new TopicProjectionError('validation-failed', 'Topic projection must return 1-12 topics.');
    if (job.sectionBackfillTopicId && (result.topics.length !== 1
      || result.topics[0]!.topicId !== job.sectionBackfillTopicId || result.topics[0]!.sections === undefined)) {
      throw new TopicProjectionError('validation-failed', 'Invalid section backfill: explicit sections must cover the existing chapter.');
    }
    const candidates = new Map(job.context.existingTopics.map((topic) => [topic.id, topic]));
    const otherCandidates = new Map((job.context.otherExistingTopics ?? []).map((topic) => [topic.id, topic]));
    const allowed = new Set([...job.sourceEventIds, ...job.context.existingTopics.flatMap((topic) => topic.sourceEventIds)]);
    const batchIds = new Set(job.sourceEventIds);
    const covered = new Set<string>();
    const touched = new Set<string>();
    const labels = new Set<string>();
    const proposals: StoredMemoryTopic[] = [];
    const checkIds = (ids: string[], label: string): string[] => {
      if (!Array.isArray(ids) || ids.length === 0 || unique(ids).length !== ids.length
        || ids.some((eventId) => typeof eventId !== 'string' || !allowed.has(eventId))) throw new TopicProjectionError('validation-failed', `Invalid topic ${label} source events.`);
      return ids;
    };
    for (const [topicIndex, proposal] of result.topics.entries()) {
      const isOtherCatalogTopic = Boolean(proposal.topicId && otherCandidates.has(proposal.topicId));
      const ids = checkIds(proposal.sourceEventIds, 'membership');
      // An unambiguous membership continuation keeps its storage identity even
      // when the model omits topicId. Ambiguous regrouping is not inferred.
      const matching = this.state.topics.filter((topic) => candidates.has(topic.id)
        && topic.sourceEventIds.some((eventId) => ids.includes(eventId)));
      const inferred = matching.length === 1 && result.topics.filter((other) =>
        Array.isArray(other.sourceEventIds) && matching[0]!.sourceEventIds.some((eventId) => other.sourceEventIds.includes(eventId))).length === 1
        ? matching[0] : undefined;
      const label = normalizeMemoryTopicLabel;
      const sameLabel = typeof proposal.title === 'string' ? this.state.topics.filter((topic) =>
        !topic.invalidated && label(topic.title) === label(proposal.title)) : [];
      // A bounded shortlist is not the global chapter namespace. Never create
      // a duplicate just because the matching chapter was not exposed.
      const unexposedSameLabel = sameLabel.filter((topic) => !candidates.has(topic.id) && !(isOtherCatalogTopic && topic.id === proposal.topicId));
      if (unexposedSameLabel.length > 0) {
        throw new TopicProjectionError('validation-failed', 'Invalid duplicate chapter label matches an unexposed existing topic.',
          {}, unexposedSameLabel.map((topic) => topic.id));
      }
      const existing = proposal.topicId ? this.state.topics.find((topic) => topic.id === proposal.topicId)
        : inferred ?? (sameLabel.length === 1 ? sameLabel[0] : undefined);
      if (sameLabel.some((topic) => topic.id !== existing?.id)) {
        throw new TopicProjectionError('validation-failed', 'Invalid duplicate chapter label conflicts with an existing topic.');
      }
      if (typeof proposal.title === 'string') {
        const key = label(proposal.title);
        if (labels.has(key)) throw new TopicProjectionError('validation-failed', 'Invalid duplicate chapter label in one projection.');
        labels.add(key);
      }
      if (proposal.topicId && (!existing || (!candidates.has(proposal.topicId) && !otherCandidates.has(proposal.topicId)))) throw new TopicProjectionError('validation-failed', 'Unknown or unexposed topic id.');
      if (isOtherCatalogTopic && ids.some((eventId) => !batchIds.has(eventId))) {
        throw new TopicProjectionError('validation-failed', 'Invalid topic membership source events.');
      }
      const topicId = existing?.id ?? `topic_${randomUUID()}`;
      if (touched.has(topicId)) throw new TopicProjectionError('validation-failed', 'A topic may be updated only once per projection.');
      touched.add(topicId);
      if (typeof proposal.title !== 'string' || !proposal.title.trim() || [...proposal.title].length > 120
        || typeof proposal.description !== 'string' || !proposal.description.trim() || [...proposal.description].length > 400) throw new TopicProjectionError('validation-failed', 'Invalid topic title or description.');
      for (const eventId of ids) if (batchIds.has(eventId)) covered.add(eventId);
      if (!Array.isArray(proposal.overview) || proposal.overview.length > 8) throw new TopicProjectionError('validation-failed', 'Topic projection must contain at most 8 overview paragraphs per chapter per batch.');
      for (const [overviewIndex, part] of proposal.overview.entries()) {
        if (part.title !== undefined && (typeof part.title !== 'string' || !part.title.trim()
          || [...part.title].length > 80)) throw new TopicProjectionError('validation-failed', 'Invalid topic overview title.');
        if (!['history', 'decision', 'change', 'open-question', 'scope'].includes(part.kind)) throw new TopicProjectionError('validation-failed', 'Invalid topic overview section.');
        validateTopicOverviewText(part.text, `topics[${topicIndex}].overview[${overviewIndex}].text`);
        checkIds(part.sourceEventIds, 'overview');
        if (part.kind !== 'scope' && part.sourceEventIds.some((eventId) => job.context!.truncatedEventIds?.includes(eventId))) {
          throw new TopicProjectionError('validation-failed', 'Truncated topic sources permit navigation scope only, not factual overview.');
        }
        if (part.sourceEventIds.length > 12 || part.sourceEventIds.some((eventId) => !ids.includes(eventId))) throw new TopicProjectionError('validation-failed', 'Overview references must belong to returned topic membership.');
        if (part.sourceEventIds.some((eventId) => !batchIds.has(eventId))
          && !candidates.get(topicId)?.overview.some((old) => digest(old) === digest(part))) throw new TopicProjectionError('validation-failed', 'Old overview evidence must be preserved verbatim; new sections need batch events.');
      }
      if (proposal.sections !== undefined && !Array.isArray(proposal.sections)) throw new TopicProjectionError('validation-failed', 'Invalid topic sections.');
      const assignments = memoryTopicMembershipSections(proposal);
      const sectionLabels = new Set<string>();
      for (const section of assignments) {
        if (!section || typeof section.title !== 'string' || !section.title.trim() || [...section.title].length > 80
          || sectionLabels.has(label(section.title))) throw new TopicProjectionError('validation-failed', 'Invalid or duplicate topic section title.');
        sectionLabels.add(label(section.title));
        checkIds(section.sourceEventIds, 'section');
        if (section.sourceEventIds.some((eventId) => !ids.includes(eventId))) throw new TopicProjectionError('validation-failed', 'Section references must belong to returned topic membership.');
        if (section.sourceEventIds.some((eventId) => !batchIds.has(eventId))
          && !memoryTopicMembershipSections(existing ?? { overview: [] }).some((old) =>
            label(old.title) === label(section.title) && section.sourceEventIds.filter((eventId) => !batchIds.has(eventId))
              .every((eventId) => old.sourceEventIds.includes(eventId)))) throw new TopicProjectionError('validation-failed', 'Old section membership must be preserved; reassignment needs batch events.');
      }
      if (proposal.sections !== undefined && ids.some((eventId) => batchIds.has(eventId)
        && !assignments.some((section) => section.sourceEventIds.includes(eventId)))) throw new TopicProjectionError('validation-failed', 'Topic sections omitted batch events.');
      const membership = unique([...(existing?.sourceEventIds ?? []).filter((eventId) => sources.has(eventId)), ...ids]);
      // Only batch Events can be reclassified. Confirming one old relation
      // cannot erase that Event's other memberships; legacy callers only append.
      const assignedIds = new Set(proposal.sections === undefined ? [] : assignments
        .flatMap((section) => section.sourceEventIds).filter((eventId) => batchIds.has(eventId)));
      const sections = existing && !existing.invalidated ? memoryTopicMembershipSections(existing) : [];
      const protectedIds = new Set(existing?.dreamingManaged ? sections.flatMap(section => section.sourceEventIds) : []);
      const memberIds = new Set(membership);
      for (const section of sections) section.sourceEventIds = section.sourceEventIds.filter((eventId) =>
        memberIds.has(eventId) && (!assignedIds.has(eventId) || protectedIds.has(eventId)));
      for (const assignment of assignments) {
        const incoming = assignment.sourceEventIds.filter(id => !protectedIds.has(id));
        if (!incoming.length) continue;
        const section = sections.find((current) => label(current.title) === label(assignment.title));
        if (section) section.sourceEventIds = unique([...section.sourceEventIds, ...incoming]);
        else sections.push({ title: assignment.title.trim(), sourceEventIds: [...incoming] });
      }
      const inherited = existing && !existing.invalidated ? existing.overview : [];
      const content = memoryTopicSectionContent({ sourceEventIds: membership, sections, overview: [...proposal.overview, ...inherited] });
      const preserveChapterHeader = Boolean(job.sectionBackfillTopicId)
        || Boolean((existing?.dreamingManaged || isOtherCatalogTopic) && existing && !existing.invalidated && existing.title.trim() && existing.description.trim());
      const memberVersions = Object.fromEntries(membership.map((eventId) => [eventId, versions.get(eventId)!]));
      proposals.push({ id: topicId, title: preserveChapterHeader ? existing!.title : proposal.title.trim(),
        ...(existing?.dreamingManaged && !existing.invalidated ? { dreamingManaged: true } : {}),
        ...(existing?.sectionAliases ? { sectionAliases: structuredClone(existing.sectionAliases) } : {}),
        description: preserveChapterHeader ? existing!.description : proposal.description.trim(),
        sourceEventIds: membership, sections: content.sections,
        overview: structuredClone(uniqueTopicOverviewEntries(content.overview)),
        sourceVersions: memberVersions,
        dependencyVersions: { ...(!existing?.invalidated ? existing?.dependencyVersions ?? {} : {}), ...memberVersions, ...job.dependencyVersions },
        projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION, invalidated: false,
        createdAt: existing?.createdAt ?? now, updatedAt: now });
    }
    if (job.sourceEventIds.some((eventId) => !covered.has(eventId))) throw new TopicProjectionError('validation-failed', 'every supplied batch Event must be assigned to a topic');
    for (const topic of proposals) {
      const index = this.state.topics.findIndex((current) => current.id === topic.id);
      if (index < 0) this.state.topics.push(topic); else this.state.topics[index] = topic;
      const pending = this.state.sectionBackfill?.[topic.id];
      if (pending) {
        for (const eventId of memoryTopicMembershipSections(topic).flatMap((section) => section.sourceEventIds)) delete pending[eventId];
        if (!Object.keys(pending).length) delete this.state.sectionBackfill![topic.id];
      }
    }
    pruneGhostTopicMemberships(this.state);
    Object.assign(this.state.projectedVersions, job.sourceVersions);
    for (const [eventId, version] of Object.entries(job.sourceVersions)) {
      if (this.state.rebuildVersions?.[eventId] === version) delete this.state.rebuildVersions[eventId];
    }
    // A redacted predecessor may span several batches or an ambiguous result.
    // Retire it only once every surviving member has actually been projected.
    this.state.topics = this.state.topics.filter((topic) => !topic.invalidated
      || topic.sourceEventIds.some((eventId) => sources.has(eventId)
        && this.state.projectedVersions[eventId] !== versions.get(eventId)));
    job.overviewRepairRequirements = undefined;
    job.status = 'completed'; job.topicIds = proposals.map((topic) => topic.id); job.context = null;
    job.leaseUntil = null; job.dependencyVersions = {}; job.candidateVersions = {};
    job.lastError = null; job.nextRetryAt = null; job.updatedAt = now;
    this.stateRevision++;
    return { topicIds: [...job.topicIds] };
  }

  fail(id: string, error: unknown, now: string, claim?: { id: string; owner: string; epoch: number }): void {
    if (claim) this.assertDreamingClaim(claim, now);
    const job = this.state.jobs.find((candidate) => candidate.id === id);
    if (!job || job.status !== 'running') return;
    const diagnostic = error instanceof TopicProjectionError ? safeTopicDiagnostics(error.diagnostics) : undefined;
    if (error instanceof TopicProjectionError && error.hintTopicIds?.length) {
      job.hintTopicIds = unique([...(job.hintTopicIds ?? []), ...error.hintTopicIds]).slice(-TOPIC_CANDIDATE_LIMIT);
    }
    job.overviewRepairRequirements = undefined;
    const message = error instanceof Error ? error.message : String(error);
    const category = diagnostic?.category ?? (/timeout|timed out/i.test(message) ? 'timeout'
      : /source.*changed|stale|not running/i.test(message) ? 'source-changed' : 'worker-failed');
    job.diagnostics = safeTopicDiagnostics({ ...diagnostic, category,
      reason: diagnostic?.reason ?? (category === 'timeout' ? 'structured model task timed out'
        : category === 'source-changed' ? 'source version changed; stale result rejected' : 'topic worker failed'),
      eventCount: job.sourceEventIds.length, candidateTopicCount: diagnostic?.candidateTopicCount ?? job.context?.existingTopics.length,
      attempt: job.attempts, splitDepth: job.splitDepth ?? 0 });
    job.status = 'failed'; job.context = null; job.leaseUntil = null;
    job.lastError = category === 'validation-failed' ? `${category}: ${job.diagnostics!.reason}` : category;
    job.nextRetryAt = !isTerminalModelError(error) && job.attempts < TOPIC_MAX_ATTEMPTS
      ? new Date(Date.parse(now) + 30_000 * 2 ** Math.max(0, job.attempts - 1)).toISOString() : null;
    job.updatedAt = now;
    // Only the bridge's explicit finish=max-tokens signal authorizes splitting.
    // At most four binary levels (12 -> 6 -> 3 -> 2 -> 1), then three
    // ordinary attempts. Every child retains the immutable source versions.
    if (category === 'max-tokens' && diagnostic?.finishReason === 'max-tokens'
      && job.sourceEventIds.length > 1 && (job.splitDepth ?? 0) < 4) {
      const middle = Math.ceil(job.sourceEventIds.length / 2);
      for (const ids of [job.sourceEventIds.slice(0, middle), job.sourceEventIds.slice(middle)]) {
        this.state.jobs.push({ ...structuredClone(job), id: `tproj_${randomUUID()}`,
          sourceEventIds: ids, sourceVersions: Object.fromEntries(ids.map((id) => [id, job.sourceVersions[id]!])),
          overviewRepairRequirements: undefined,
          dependencyVersions: {}, candidateVersions: {}, status: 'pending', attempts: 0,
          diagnostics: undefined, splitDepth: (job.splitDepth ?? 0) + 1,
          topicIds: [], superseded: false, lastError: null, nextRetryAt: job.nextRetryAt,
          createdAt: now, updatedAt: now });
      }
      job.superseded = true; job.nextRetryAt = null;
    }
    this.stateRevision++;
  }

  private requireJob(id: string): TopicProjectionJob {
    const job = this.state.jobs.find((candidate) => candidate.id === id);
    if (!job) throw new Error(`Unknown topic projection: ${id}`);
    return job;
  }

  private requeue(previous: TopicProjectionJob, ids: readonly string[], versions: ReadonlyMap<string, string>, now: string): TopicProjectionJob {
    const job: TopicProjectionJob = {
      ...structuredClone(previous), sourceEventIds: [...ids],
      overviewRepairRequirements: undefined,
      sourceVersions: Object.fromEntries(ids.map((id) => [id, previous.sourceVersions[id]!])),
      id: `tproj_${randomUUID()}`, status: 'pending', attempts: 0,
      superseded: false, context: null, dependencyVersions: {}, candidateVersions: {}, topicIds: [],
      diagnostics: undefined, splitDepth: 0,
      lastError: null, nextRetryAt: null, leaseUntil: null, createdAt: now, updatedAt: now,
    };
    previous.superseded = true;
    previous.updatedAt = now;
    this.state.jobs.push(job);
    const bootstrap = this.state.bootstrap;
    if (bootstrap && job.sourceEventIds.some((eventId) => bootstrap.sourceVersions[eventId] === versions.get(eventId))) {
      bootstrap.status = 'pending';
      bootstrap.completedAt = null;
    }
    return job;
  }

  retry(id: string, events: readonly EventCard[], now: string, singleAttempt = false): { jobId: string; status: 'pending' } {
    const previous = this.requireJob(id);
    const sources = new Map(events.filter(visible).map((event) => [event.id, event]));
    const versions = sourceVersions(sources);
    const ids = memoryTopicUnfinishedJobEventIds(previous, this.state, versions);
    if (previous.superseded || previous.status !== 'failed'
      || !jobInputsCurrent(previous, versions) || !ids.length) {
      throw new Error('Topic retry conflict: failure is no longer current or retryable.');
    }
    const job = this.requeue(previous, ids, versions, now);
    if (singleAttempt) job.attempts = TOPIC_MAX_ATTEMPTS - 1;
    delete job.dismissedAt;
    job.manualAttemptPending = true;
    this.stateRevision++;
    this.synchronize(events, now);
    return { jobId: job.id, status: 'pending' };
  }
}
