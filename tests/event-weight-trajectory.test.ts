import { describe, expect, it } from 'vitest'
import { eventWeightTrajectory } from '../src/event-weight-trajectory.js'

const event = {
  id: 'evt_1',
  formedTurn: 2,
  criticality: 'routine',
  status: 'active',
  weight: { mentionCount: 1, lastAdoptedTurn: 2, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
} as const

describe('eventWeightTrajectory', () => {
  it.each([
    { status: 'active', pinned: true, forcedCap: null, expected: 1 },
    { status: 'active', pinned: false, forcedCap: 0.25, expected: 0.25 },
    { status: 'archived', pinned: false, forcedCap: null, expected: 0 },
    { status: 'forgotten', pinned: true, forcedCap: null, expected: 0 },
  ] as const)('skips interpolation for $status, pinned=$pinned, cap=$forcedCap', ({ status, pinned, forcedCap, expected }) => {
    const trajectory = eventWeightTrajectory({
      ...event, status, weight: { ...event.weight, pinned, forcedCap },
    }, { currentTurn: 8, blocks: [], usageReceipts: [] })
    expect(trajectory.currentWeight).toBe(expected)
    expect(trajectory.points).toEqual([
      { turn: 2, weight: 1, kind: 'creation', label: '形成' },
      { turn: 8, weight: expected, kind: 'current', label: '当前' },
    ])
  })

  it('keeps confirmed turns when incomplete session data excludes a receipt from the visible history', () => {
    const receipt = { eventIds: [event.id], createdAt: '2026-08-18T00:01:00.000Z' }
    const trajectory = eventWeightTrajectory({
      ...event, weight: { ...event.weight, mentionCount: 3, lastAdoptedTurn: 7 },
    }, {
      currentTurn: 8,
      blocks: [],
      usageReceipts: [
        { ...receipt, id: 'blank', audit: { sessionId: ' ', turn: 7 } },
        { ...receipt, id: 'valid', audit: { sessionId: 'session', turn: 3 } },
      ],
    })
    expect(trajectory.historyComplete).toBe(true)
    expect(trajectory.recordedAdoptionTurns).toEqual([3, 7])
    expect(trajectory.adoptionHistoryComplete).toBe(false)
    expect(trajectory.adoptionHistory).toEqual([{
      receiptId: 'valid', createdAt: receipt.createdAt, sessionId: 'session', turn: 3, relativeTurn: 1, evidenceRefs: [],
    }])
  })

  it('preserves zero decay and the sampling limit across a long interval', () => {
    const trajectory = eventWeightTrajectory(event, {
      currentTurn: 1026, eventDecayLambda: 0, blocks: [], usageReceipts: [],
    })
    expect(trajectory.points.filter(({ kind }) => kind === 'sample')).toHaveLength(256)
    expect(trajectory.points.every(({ weight }) => weight === 1)).toBe(true)
    expect(trajectory.points.at(-1)).toEqual({ turn: 1026, weight: 1, kind: 'current', label: '当前' })
  })
})
