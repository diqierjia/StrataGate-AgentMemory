import { describe, expect, it } from 'vitest';
import { StrataGate, bm25Rank, rrfRank, searchTokens, weightedSearchTokens, type Experience } from '../src/index.js';
import { EventSearchCache } from '../src/event-search.js';

describe('auditable hybrid ranking', () => {
  const documents = [
    { id: 'alpha', title: 'PostgreSQL migration', body: 'Move the project database to PostgreSQL.' },
    { id: 'beta', title: 'Design review', body: 'Review the application layout.' },
  ];

  it('uses BM25 lexical ranking and returns no candidates on a real zero match', () => {
    const ranked = bm25Rank(documents, 'PostgreSQL database', (item) =>
      weightedSearchTokens([[item.title, 3], [item.body, 1]]));
    expect(ranked.map(({ item }) => item.id)).toEqual(['alpha']);
    expect(bm25Rank(documents, 'watermelon', (item) => searchTokens(`${item.title} ${item.body}`))).toEqual([]);
  });

  it('fuses independent rankings without hiding their deterministic order', () => {
    const fused = rrfRank([
      [documents[0]!, documents[1]!],
      [documents[1]!, documents[0]!],
    ]);
    expect(fused.map(({ item }) => item.id)).toEqual(['alpha', 'beta']);
    expect(fused[0]?.score).toBeGreaterThan(0);
  });

  it('reuses weighted frequencies, never corpus scores, and invalidates edited fields', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    const block = (await memory.appendTurn({ user: '选用 SQLite', assistant: 'ok' }, { deferDerivation: true })).sealedBlock!;
    for (const title of ['SQLite 备份', 'SQLite 数据库', '归档']) {
      await memory.addEvent({ title, summary: '迁移决定', tags: ['Atlas'], quotes: ['保留备份'],
        temporal: { participants: ['小王'], eventType: 'decision', happenedStart: '2026-01-02', originalText: '去年' },
        sourceMessageIds: [block.l5Raw[0]!.id], sourceBlockId: block.id });
    }
    const cache = new EventSearchCache();
    const items = memory.listEvents();
    const first = items[0]!;
    const initial = cache.document(first);
    expect(cache.document(first)).toBe(initial);
    for (const candidates of [items, items.slice(1), items.slice(0, 1)]) {
      for (const query of ['SQLite 备份', 'Atlas 小王', '2026 迁移', '未知']) {
        expect(bm25Rank(candidates, query, event => cache.document(event)))
          .toEqual(bm25Rank(candidates, query, event => weightedSearchTokens(cache.document(event).fields)));
      }
    }
    const lookup = (query: string) => memory.searchEvents(query, { trackRetrieval: false });
    expect(await lookup('小王')).toHaveLength(3);
    first.temporal.participants![0] = '小陈';
    first.tags.push('Vega');
    first.quotes[0] = 'Orion';
    expect(cache.document(first)).not.toBe(initial);
    expect(await lookup('小王')).toHaveLength(2);
    for (const query of ['小陈', 'Vega', 'Orion']) expect((await lookup(query))[0]?.event.id).toBe(first.id);
    await memory.forgetEvent(first.id);
    expect(await lookup('Vega')).toEqual([]);
    await memory.restoreEvent(first.id);
    expect(await lookup('Vega')).toHaveLength(1);
    const tiny = new EventSearchCache(1);
    expect(tiny.document(first)).not.toBe(tiny.document(first));
    expect(tiny.document(first)).toEqual(cache.document(first));
    await memory.close();
  });
});


describe('experience session isolation', () => {
  it('fails closed without a thread and only includes fully sourced matching sessions', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    try {
      const a = (await memory.appendTurn({ user: 'alpha', assistant: 'ok', threadId: 'a' })).sealedBlock!.l5Raw[0]!.id;
      const b = (await memory.appendTurn({ user: 'beta', assistant: 'ok', threadId: 'b' })).sealedBlock!.l5Raw[0]!.id;
      await memory.reserveUserMessage({ id: 'open-a', content: 'open alpha', threadId: 'a' });
      const make = (id: string, scope: Experience['scope'], sourceMessageIds: string[]): Experience => ({
        id, title: id, content: 'marker', scope, sourceMessageIds, sourceEventIds: [], status: 'active', createdAt: '', updatedAt: '',
      });
      (memory as unknown as { experiences: Experience[] }).experiences.push(
        make('a', 'session', [a]), make('b', 'session', [b]), make('mixed', 'session', [a, b]),
        make('open', 'session', ['open-a']), make('empty', 'session', []),
        make('project', 'project', [a]), make('user', 'user', [b]));
      const ids = (thread?: string, all = false) => memory.searchExperiences('', 20, 0, false, thread, { includeAllSessions: all }).map(item => item.id);
      for (const thread of [undefined, '', '   ', 'missing']) expect(ids(thread)).toEqual(['project', 'user']);
      expect(ids('a')).toEqual(['a', 'open', 'project', 'user']);
      expect(ids('b')).toEqual(['b', 'project', 'user']);
      expect(ids(undefined, true)).toEqual(['a', 'b', 'mixed', 'open', 'empty', 'project', 'user']);
    } finally { await memory.close(); }
  });
});
