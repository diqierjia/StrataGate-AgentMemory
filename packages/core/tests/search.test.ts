import { describe, expect, it } from 'vitest';
import { StrataGate, bm25Rank, rrfRank, searchTokens, weightedSearchTokens, type Experience } from '../src/index.js';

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
