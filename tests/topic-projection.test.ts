import { describe, expect, it } from 'vitest'
import { TopicProjectionError, type TopicProjectionContext } from '@diqier/stratagate'
import {
  normalizeTopicProjectionRaw, parseTopicProjection, topicProjectionPayload, validateTopicOverviewFields,
} from '../src/topic-projection.js'

function context(): TopicProjectionContext {
  return {
    jobId: 'projection',
    events: [{
      id: 'new', title: '迁移', summary: '计划迁移', tags: [], temporal: {}, catalogHints: ['运维'],
      quotes: ['原文'], sourceMessageIds: ['message'], sourceBlockId: 'block',
      scope: 'project', criticality: 'routine', status: 'active', supersededBy: null,
      weight: { mentionCount: 1, lastAdoptedTurn: 1, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
      createdAt: '2026-10-06T00:00:00.000Z', updatedAt: '2026-10-06T00:00:00.000Z',
    }],
    existingTopics: [{
      id: 'database', title: '数据库', description: '选型与迁移', sourceEventIds: ['old1', 'old2'], totalSourceEvents: 2,
      overview: [{ kind: 'history', text: '曾评估数据库选型。', sourceEventIds: ['old1', 'old2'] }],
    }],
  }
}

describe('Topic projection without a model session', () => {
  it('rejects a catalog id after the entire lightweight catalog is dropped for budget', () => {
    const input = context()
    const chapter = input.existingTopics[0]!
    input.existingTopics = Array.from({ length: 12 }, (_, index) => ({
      ...chapter, id: `topic${index}`, title: `章${index}`,
      overview: Array.from({ length: 3 }, (_, part) => ({
        kind: 'history' as const, text: `${part}${'甲'.repeat(550)}`, sourceEventIds: ['old1'],
      })),
    }))
    input.otherExistingTopics = [{ id: 'omitted', title: '其他章节' }]
    const { payload, shownContext } = topicProjectionPayload(input, 1024)
    expect(payload).not.toHaveProperty('otherExistingTopics')
    expect(payload).toMatchObject({ existingTopics: expect.arrayContaining([expect.objectContaining({ id: 'topic0' })]) })
    const proposal = (topicId?: string) => ({ topics: [{
      ...(topicId === undefined ? {} : { topicId }), title: '迁移', description: '迁移记录', sourceEventIds: ['new'],
      sections: [{ title: '计划', sourceEventIds: ['new'] }], overview: [],
    }] })
    for (const id of ['omitted', 'unknown']) {
      expect(() => parseTopicProjection(proposal(id), shownContext)).toThrowError(
        new TopicProjectionError('validation-failed', 'unknown or repeated topicId'),
      )
    }
    expect(parseTopicProjection(proposal('topic0'), shownContext)).toEqual(proposal('topic0'))
    expect(parseTopicProjection(proposal(), shownContext)).toEqual(proposal())
    expect(shownContext.otherExistingTopics ?? []).toEqual([])
    expect(input.otherExistingTopics).toEqual([{ id: 'omitted', title: '其他章节' }])
  })

  it('keeps a required backfill chapter and omits a trailing candidate without changing the worker input', () => {
    const input = context()
    input.sectionBackfillTopicId = 'database'
    input.existingTopics.push({ ...input.existingTopics[0]!, id: 'extra', description: '甲'.repeat(60_000) })
    const { payload, shownContext } = topicProjectionPayload(input, 1024)
    expect(payload).toEqual({
      jobId: 'projection', sectionBackfillTopicId: 'database', outputTokenBudget: 1024,
      evidenceCompleteness: 'bounded-navigation-cards; retrieve Event and original-source evidence before relying on factual content',
      events: [{ id: 'new', title: '迁移', summary: '计划迁移', tags: [], temporal: {}, catalogHints: ['运维'], status: 'active', supersededBy: null }],
      truncatedEventIds: [], existingTopics: [input.existingTopics[0]], candidateTopicsOmitted: 1,
    })
    expect(shownContext.existingTopics).toEqual([input.existingTopics[0]])
    expect(input.existingTopics).toHaveLength(2)
  })

  it('only repairs optional blanks and keeps malformed entries for schema validation', () => {
    const raw = { topics: [null, { topicId: null, overview: [{ title: ' ', text: null }, 3] }, { topicId: 0, overview: false }] }
    const original = structuredClone(raw)
    expect(normalizeTopicProjectionRaw(raw)).toStrictEqual({
      topics: [null, { overview: [{ text: null }, 3] }, { topicId: 0, overview: false }],
    })
    expect(raw).toStrictEqual(original)
  })

  it('reports the exact position of invalid overview text without echoing its value', () => {
    const raw = { topics: [{ overview: [] }, { overview: [{ text: '有效' }, { text: { private: '原文' } }] }] }
    expect(() => validateTopicOverviewFields(raw)).toThrowError(expect.objectContaining({
      diagnostics: expect.objectContaining({
        category: 'schema-invalid', reason: 'overview.text must be a string', fieldPath: 'topics[1].overview[1].text',
      }),
    }))
  })

  it('allows reordered old references only when the old overview is preserved verbatim', () => {
    const input = context()
    const entry = { ...input.existingTopics[0]!.overview[0]!, sourceEventIds: ['old2', 'old1'] }
    const result = { topics: [{
      topicId: 'database', title: '数据库', description: '选型与迁移', sourceEventIds: ['old1', 'old2', 'new'],
      sections: [{ title: '计划', sourceEventIds: ['new'] }], overview: [entry],
    }] }
    expect(parseTopicProjection(result, input)).toStrictEqual(result)
    entry.text += ' '
    expect(() => parseTopicProjection(result, input)).toThrowError(new TopicProjectionError(
      'validation-failed', 'old overview evidence may only be preserved verbatim; rewritten entries must cite batch Events only',
    ))
  })
})
