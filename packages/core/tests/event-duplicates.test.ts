import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StrataGate, eventDuplicateCompatible, eventDuplicateFingerprint, eventDuplicateSimilarity, eventDuplicateText, isExactEventDuplicate, scanEventDuplicates, searchTokens,
  type EventCard, type EventCardInput, type EventDuplicateDecider } from '../src/index.js';

const fact = { title: 'Project storage preference', summary: 'The project uses SQLite for local durable storage.',
  scope: 'project' as const, criticality: 'preference' as const };
const summary = async () => ({ l0Title: 'Storage', l0Tags: [], l1Summary: fact.summary, l2Keypoints: [], shouldExtract: true });
function memoryWith(extras: { eventDuplicateDecider?: EventDuplicateDecider } = {}) {
  return StrataGate.inMemory({ blockTurnSize: 1, summarizer: summary, ...extras,
    extractor: async ({ target }) => ({ shouldExtract: true, reason: 'fact', events: [
      { ...fact, sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id] },
      { ...fact, sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id] },
    ] }) });
}
async function seed(memory: StrataGate, changes: Partial<EventCardInput> = {}) {
  const block = (await memory.appendTurn({ user: 'Source fact', assistant: 'Saved.' }, { deferDerivation: true })).sealedBlock!;
  return memory.addEvent({ ...fact, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id], ...changes });
}

describe('automatic Event duplicate gate and full-pool scan', () => {
  it('coalesces repeated outputs within one Block and requires an AI draft for cross-Block consolidation', async () => {
    const decide=vi.fn(async()=>({action:'KEEP_LEFT' as const,confidence:.99,reason:'same fact',draft:{title:fact.title,summary:fact.summary}}));
    const memory = memoryWith({eventDuplicateDecider:decide});
    const first = await memory.appendTurn({ user: 'SQLite is preferred.', assistant: 'Saved.' });
    expect(first.extractedEvents).toHaveLength(1);
    const before = structuredClone(memory.listEvents()[0]);
    const jobsBefore = memory.listGraphProjectionJobs().length;
    const second = await memory.appendTurn({ user: 'SQLite is still preferred.', assistant: 'Saved again.' });
    expect(second.extractedEvents).toEqual([]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(memory.listEvents().filter(card=>card.status==='active')).toHaveLength(1);
    expect(memory.listEvents()[0]!.weight).toEqual({...before!.weight,lastAdoptedTurn:memory.exportSnapshot().currentTurn});
    expect(memory.listEvents()[0]!.sourceMessageIds).toHaveLength(2);
    expect(memory.listGraphProjectionJobs()).toHaveLength(jobsBefore);
    expect(memory.listBlocks()).toHaveLength(2);
    expect(memory.listBlocks().every(({ processingStatus }) => processingStatus === 'ready')).toBe(true);
    expect(memory.listExtractionJobs().every(({ status }) => status === 'succeeded')).toBe(true);
  });

  it.each([
    { scope: 'session' as const }, { summary: fact.summary + ' Remote storage will use PostgreSQL.' },
    { temporal: { happenedStart: '2026-10-19', eventType: 'change' } },
    { temporal: { status: 'planned' as const, eventType: 'plan' } },
    { temporal: { sameEventId: 'old-event' } },
  ])('preserves distinct facts or progression (%j)', async (change) => {
    const existing = { ...fact, temporal: { eventType: 'other' } };
    expect(isExactEventDuplicate(existing, { ...existing, ...change })).toBe(false);
  });

  it('does not treat the same wording about an undated recurring occurrence as an exact duplicate', () => {
    const incident = { ...fact, temporal: { eventType: 'incident' } };
    expect(isExactEventDuplicate(incident, incident)).toBe(false);
  });

  it('does not let similarity override changed version numbers, negation, or additional source quotations', () => {
    expect(eventDuplicateCompatible({ ...fact, summary: 'The project runs version 1.2.' }, { ...fact, summary: 'The project runs version 1.3.' })).toBe(false);
    expect(eventDuplicateCompatible(fact, { ...fact, summary: 'The project does not use SQLite for local durable storage.' })).toBe(false);
    expect(isExactEventDuplicate(fact, { ...fact, quotes: ['A new constraint is only present in this quote.'] })).toBe(false);
  });

  it('checks the agent-authored pool before adding an extracted equivalent fact', async () => {
    const text = 'The user prefers SQLite for local storage.';
    const memory = StrataGate.inMemory({ blockTurnSize: 1, summarizer: summary,
      eventDuplicateDecider:async()=>({action:'KEEP_LEFT',confidence:.99,reason:'same fact',draft:{title:text,summary:text}}),
      extractor: async ({ target }) => ({ shouldExtract: true, reason: 'same fact', events: [{ title: text, summary: text,
        sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id] }] }) });
    await memory.recordAgentEvent({ content: text });
    expect(memory.listAgentEvents()).toHaveLength(1);
    const result = await memory.appendTurn({ user: text, assistant: 'Saved.' });
    expect(result.extractedEvents).toEqual([]);
    expect(memory.listEvents().filter(card=>card.status==='active')).toEqual([]);
    expect(memory.listAgentEvents()[0]!.weight.mentionCount).toBe(1);
  });

  it('does not archive an Event that is another card’s explicit history anchor', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    const a = await seed(memory); const b = await seed(memory);
    const [pair] = await scanEventDuplicates(memory.listEvents());
    await seed(memory, { summary: 'A later development', temporal: { sameEventId: b.id } });
    expect(await memory.archiveDuplicateEvent(pair!, a.id)).toBe(false);
  });

  it.each(['approve', 'uncertain', 'failed', 'forgotten-during-review'] as const)('checks semantic candidates without risking unreviewed new facts (%s)', async (mode) => {
    let memory: StrataGate;
    let old: EventCard;
    const decide = vi.fn(async () => {
      if (mode === 'failed') throw new Error('model offline');
      if (mode === 'forgotten-during-review') await memory.forgetEvent(old.id);
      return { action: 'KEEP_LEFT' as const, confidence: mode === 'uncertain' ? .8 : .99, reason: 'same durable fact',draft:{title:fact.title,summary:fact.summary} };
    });
    memory = memoryWith({ eventDuplicateDecider: decide });
    old = await seed(memory, { summary: 'The project uses SQLite for durable local storage.' });
    await memory.resumePendingWork();
    expect(decide).toHaveBeenCalled();
    expect(memory.listEvents().filter(({ status }) => status === 'active')).toHaveLength(mode === 'approve' || mode === 'forgotten-during-review' ? 1 : 2);
    if (mode === 'approve') expect(memory.listEvents()[0]!.id).toBe(old.id);
    expect(memory.listBlocks()[0]!.processingStatus).toBe('ready');
  });

  it('scans every live card in both pools without mutating memory or hiding late duplicates', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    const originals: EventCard[] = [];
    for (let i = 0; i < 110; i++) originals.push(await seed(memory, { title: `Unrelated ${i}`, summary: `Independent fact number ${i}.` }));
    const old = await seed(memory);
    const copy = await seed(memory);
    await memory.recordAgentEvent({ content: 'A distinct agent-authored fact about a calendar.' });
    const before = memory.exportSnapshot();
    const all = memory.listAllEvents();
    const pairs = await scanEventDuplicates(all);
    expect(pairs).toContainEqual(expect.objectContaining({ leftId: old.id, rightId: copy.id, exact: true }));
    expect(memory.exportSnapshot()).toEqual(before);
    const forgotten = { ...copy, id: 'forgotten', status: 'forgotten' as const };
    expect((await scanEventDuplicates([old, forgotten]))).toEqual([]);
  });

  it('archives atomically with stale/pinned guards, idempotence, and intact provenance across SQLite reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-duplicates-'));
    const database = join(directory, 'memory.db');
    let memory = await StrataGate.open({ database, namespace: 'test', blockTurnSize: 1,
      graphEnabled: true, graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }) });
    try {
      const a = await seed(memory); const b = await seed(memory);
      const [pair] = await scanEventDuplicates(memory.listEvents());
      const raw = structuredClone(memory.listBlocks());
      await memory.pinEvent(b.id);
      expect(await memory.archiveDuplicateEvent(pair!, a.id)).toBe(false);
      await memory.pinEvent(b.id, false);
      expect(await memory.archiveDuplicateEvent(pair!, a.id)).toBe(true);
      expect(await memory.archiveDuplicateEvent(pair!, a.id)).toBe(true);
      await memory.close();
      memory = await StrataGate.open({ database, namespace: 'test' });
      expect(memory.listEvents().find(({ id }) => id === b.id)).toMatchObject({ status: 'archived', supersededBy: a.id, sourceMessageIds: b.sourceMessageIds });
      expect(memory.listBlocks()).toEqual(raw);
      expect((await memory.searchEvents('SQLite')).map(({ event }) => event.id)).toEqual([a.id]);
      expect(memory.listGraphProjectionJobs().some(({ sourceEventIds }) => sourceEventIds.includes(a.id))).toBe(true);
    } finally { await memory.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('checks stale factual data even if a model previously judged it a duplicate', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    const a = await seed(memory); const b = await seed(memory);
    const [pair] = await scanEventDuplicates(memory.listEvents());
    await memory.forgetEvent(b.id);
    expect(await memory.archiveDuplicateEvent(pair!, a.id)).toBe(false);
    expect(eventDuplicateFingerprint(b)).not.toBe(pair!.rightFingerprint);
    expect(eventDuplicateCompatible(a, { ...b, temporal: { happenedStart: '2026-10-18' } })).toBe(false);
  });

  const makeScanCard = (id: string, title: string, summary: string, status: EventCard['status'] = 'active'): EventCard => ({
    id,
    title,
    summary,
    quotes: [],
    scope: 'project',
    status,
    criticality: 'routine',
    sourceBlockIds: ['blk_1'],
    sourceMessageIds: ['msg_1'],
    formedTurn: 1,
    tags: [],
    temporal: { mentionedAt: '2026-11-29T00:00:00.000Z' },
    supersededBy: null,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:00.000Z',
    weight: { mentionCount: 1, lastAdoptedTurn: 1, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
  });

  it('scales across thousands of events sharing high-frequency tokens without missing exact or 0.8-boundary duplicates', async () => {
    const cards = Array.from({ length: 3000 }, (_, i) =>
      makeScanCard(`ev_${i}`, `StrataGate memory architecture note`, `project sqlite storage milestone alpha_${i} beta_${i}`),
    );
    // 4-of-5 token subset duplicate (Jaccard = 0.8 exactly) + exact short-text duplicate
    cards.push(makeScanCard('ev_near_a', 'rareone raretwo rarethree', 'rarefour rarefive'));
    cards.push(makeScanCard('ev_near_b', 'rareone raretwo rarethree', 'rarefour'));
    cards.push(makeScanCard('ev_short_a', 'ok', 'hi'));
    cards.push(makeScanCard('ev_short_b', 'ok', 'hi'));
    const started = Date.now();
    const pairs = await scanEventDuplicates(cards);
    const elapsedMs = Date.now() - started;
    expect(pairs.map(({ leftId, rightId }) => `${leftId}:${rightId}`)).toEqual(['ev_near_a:ev_near_b', 'ev_short_a:ev_short_b']);
    expect(elapsedMs).toBeLessThan(8000);
  }, 15_000);

  it('matches brute-force scanEventDuplicates exactly across empty, short, Han, and randomized corpora', async () => {
    const corpus: EventCard[] = [
      makeScanCard('empty_1', '', ''),
      makeScanCard('empty_2', '   ', '\n'),
      makeScanCard('short_1', 'ok', 'hi'),
      makeScanCard('short_2', 'ok', 'hi'),
      makeScanCard('short_diff', 'ok', 'bye'),
      makeScanCard('b8_a', 'w1 w2 w3 w4 w5', 'w6 w7 w8 w9 w10'),
      makeScanCard('b8_b', 'w1 w2 w3 w4 w5', 'w6 w7 w8'),
      makeScanCard('b7_miss', 'w1 w2 w3 w4 w5', 'w6 w7'),
      makeScanCard('han_a', '项目长期记忆架构', '事件去重扫描前缀过滤'),
      makeScanCard('han_b', '项目长期记忆架构', '事件去重扫描前缀', 'superseded'),
      makeScanCard('forgotten_copy', '项目长期记忆架构', '事件去重扫描前缀过滤', 'forgotten'),
    ];

    let state = 0x12345678;
    const nextInt = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % limit;
    };
    const vocab = ['project', 'stratagate', 'memory', 'sqlite', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', '记忆', '扫描'];
    for (let i = 0; i < 120; i++) {
      const len = nextInt(10);
      const words = Array.from({ length: len }, (_, idx) => (idx < 2 && nextInt(4) > 0 ? vocab[idx]! : vocab[nextInt(vocab.length)]!));
      const split = Math.floor(words.length / 2);
      corpus.push(makeScanCard(`rand_${i}`, words.slice(0, split).join(' '), words.slice(split).join(' '), i % 7 === 0 ? 'superseded' : 'active'));
    }

    const actual = await scanEventDuplicates(corpus);
    const live = corpus.filter(({ status }) => status === 'active' || status === 'superseded');
    const oracleKeys = new Set<string>();
    for (let left = 0; left < live.length; left++) {
      for (let right = left + 1; right < live.length; right++) {
        const a = live[left]!;
        const b = live[right]!;
        const exactText = eventDuplicateText(a) === eventDuplicateText(b);
        const aTokens = new Set(searchTokens(`${a.title} ${a.summary}`));
        const bTokens = new Set(searchTokens(`${b.title} ${b.summary}`));
        let shared = 0;
        for (const token of aTokens) if (bTokens.has(token)) shared++;
        const union = aTokens.size + bTokens.size - shared;
        const similarity = union ? shared / union : 0;
        if (!exactText && (shared < 3 || similarity < .8)) continue;
        expect(similarity).toBeCloseTo(shared >= 3 ? eventDuplicateSimilarity(a, b) : similarity, 12);
        oracleKeys.add(`${a.id}|${b.id}|${isExactEventDuplicate(a, b)}|${similarity.toFixed(12)}`);
      }
    }

    const actualKeys = new Set(actual.map((p) => `${p.leftId}|${p.rightId}|${p.exact}|${p.similarity.toFixed(12)}`));
    expect(actualKeys.size).toBe(actual.length);
    expect(actualKeys).toEqual(oracleKeys);
    expect(actualKeys.has('empty_1|empty_2|false|0.000000000000')).toBe(true);
    expect(actualKeys.has('short_1|short_2|true|1.000000000000')).toBe(true);
    expect(actualKeys.has('b8_a|b8_b|false|0.800000000000')).toBe(true);
    expect([...actualKeys].some((k) => k.includes('short_diff') || k.includes('forgotten_copy') || k.startsWith('b8_a|b7_miss'))).toBe(false);
  });
});
