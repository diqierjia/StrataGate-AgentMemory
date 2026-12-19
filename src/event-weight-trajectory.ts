import {
  DEFAULT_EVENT_DECAY_LAMBDA,
  memoryWeightAt,
  type EventCard,
  type MemoryBlock,
  type UsageReceipt,
} from '@diqier/stratagate'

type TrajectoryEvent = Pick<EventCard, 'id' | 'formedTurn' | 'sourceBlockId' | 'status' | 'weight' | 'criticality'>

interface TrajectoryContext {
  currentTurn: number
  eventDecayLambda?: number | undefined
  blocks: readonly Pick<MemoryBlock, 'id' | 'endTurn'>[]
  usageReceipts: readonly Pick<UsageReceipt, 'id' | 'eventIds' | 'createdAt' | 'audit'>[]
}

interface EventWeightTrajectoryPoint {
  turn: number
  weight: number
  kind: 'sample' | 'creation' | 'adoption' | 'current'
  label?: string
  adoptionCount?: number
}

interface EventWeightTrajectorySegment {
  certainty: 'known' | 'incomplete'
  points: EventWeightTrajectoryPoint[]
}

function sampledEventWeight(
  event: TrajectoryEvent,
  turn: number,
  lastAdoptedTurn: number,
  mentionCount: number,
  eventDecayLambda = DEFAULT_EVENT_DECAY_LAMBDA,
): number {
  return memoryWeightAt({
    status: event.status,
    weight: { ...event.weight, lastAdoptedTurn, mentionCount },
  }, turn, eventDecayLambda)
}

function appendWeightSegment(
  points: EventWeightTrajectoryPoint[],
  event: TrajectoryEvent,
  fromTurn: number,
  toTurn: number,
  mentionCount: number,
  eventDecayLambda = DEFAULT_EVENT_DECAY_LAMBDA,
): void {
  if (toTurn < fromTurn) return
  if (toTurn === fromTurn) return
  const span = toTurn - fromTurn
  const samples = Math.min(256, Math.max(12, Math.ceil(span * 12)))
  const step = span / samples
  for (let turn = fromTurn; turn < toTurn; turn += step) {
    points.push({ turn, weight: sampledEventWeight(event, turn, fromTurn, mentionCount, eventDecayLambda), kind: 'sample' })
  }
  points.push({ turn: toTurn, weight: sampledEventWeight(event, toTurn, fromTurn, mentionCount, eventDecayLambda), kind: 'sample' })
}

export function eventWeightTrajectory(event: TrajectoryEvent, context: TrajectoryContext) {
  const { currentTurn, blocks, usageReceipts } = context
  const eventDecayLambda = context.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA
  const formedTurn = Number.isSafeInteger(event.formedTurn) && event.formedTurn! >= 0
    ? event.formedTurn!
    : null
  const sourceBlock = blocks.find(({ id }) => id === event.sourceBlockId)
  const sourceBlockEndTurn = Number.isSafeInteger(sourceBlock?.endTurn) && sourceBlock!.endTurn >= 0
    ? sourceBlock!.endTurn
    : null
  const effectiveAdoptions = Math.max(0, event.weight.mentionCount - 1)
  const adoptionReceipts = usageReceipts.filter(({ eventIds }) => eventIds.includes(event.id))
  const adoptionTurns = adoptionReceipts
    .map(({ audit }) => audit?.turn)
    .filter((turn): turn is number => Number.isSafeInteger(turn) && turn! >= 0)
    .sort((left, right) => left - right)
  const confirmedAdoptionTurns = [...adoptionTurns]
  if (effectiveAdoptions > 0 && Number.isSafeInteger(event.weight.lastAdoptedTurn) && event.weight.lastAdoptedTurn >= 0) {
    confirmedAdoptionTurns.push(event.weight.lastAdoptedTurn)
  }
  confirmedAdoptionTurns.sort((left, right) => left - right)
  const groupedAdoptions = [...new Set(confirmedAdoptionTurns)].map((turn) => ({
    turn,
    adoptionCount: Math.max(1, adoptionTurns.filter((value) => value === turn).length),
  }))
  const earliestKnownAdoptionTurn = groupedAdoptions[0]?.turn ?? null
  const trajectoryStartTurn = formedTurn ?? sourceBlockEndTurn ?? earliestKnownAdoptionTurn ?? currentTurn
  const formationTurnSource = formedTurn !== null ? 'formedTurn' : sourceBlockEndTurn !== null ? 'sourceBlock' : null
  const historyComplete = adoptionReceipts.length === effectiveAdoptions
    && adoptionTurns.length === adoptionReceipts.length
    && (effectiveAdoptions === 0 || adoptionTurns.at(-1) === event.weight.lastAdoptedTurn)
    && adoptionTurns.every((turn) => turn >= trajectoryStartTurn)
    && (effectiveAdoptions > 0 || event.weight.lastAdoptedTurn === trajectoryStartTurn)
  const adoptionHistoryComplete = adoptionReceipts.length === effectiveAdoptions
    && adoptionReceipts.every((receipt) => Boolean(receipt.createdAt)
      && Number.isFinite(Date.parse(receipt.createdAt))
      && Boolean(receipt.audit?.sessionId?.trim())
      && Number.isSafeInteger(receipt.audit?.turn)
      && receipt.audit!.turn! >= 0)
    && (formedTurn === null || adoptionReceipts.every((receipt) => receipt.audit!.turn! >= formedTurn))
  const adoptionHistory = adoptionReceipts
      .filter((receipt) => Boolean(receipt.createdAt)
        && Number.isFinite(Date.parse(receipt.createdAt))
        && Boolean(receipt.audit?.sessionId?.trim())
        && Number.isSafeInteger(receipt.audit?.turn)
        && receipt.audit!.turn! >= 0
        && (formedTurn === null || receipt.audit!.turn! >= formedTurn))
      .map((receipt) => ({
        receiptId: receipt.id,
        createdAt: receipt.createdAt,
        sessionId: receipt.audit!.sessionId!,
        turn: receipt.audit!.turn!,
        ...(formedTurn === null ? {} : { relativeTurn: receipt.audit!.turn! - formedTurn }),
        evidenceRefs: receipt.audit?.evidenceRefs ?? [],
      }))
      .sort((left, right) => left.turn - right.turn || left.createdAt.localeCompare(right.createdAt))
  const canInterpolate = event.status !== 'forgotten' && event.status !== 'archived'
    && event.weight.forcedCap === null && !event.weight.pinned
  const segments: EventWeightTrajectorySegment[] = []
  const originPoint: EventWeightTrajectoryPoint | null = formationTurnSource
    ? { turn: trajectoryStartTurn, weight: 1, kind: 'creation', label: formationTurnSource === 'formedTurn' ? '形成' : '来源' }
    : null

  if (canInterpolate && historyComplete && originPoint) {
    const lifecycle: EventWeightTrajectoryPoint[] = [originPoint]
    let anchorTurn = trajectoryStartTurn
    let mentionCount = 1
    for (const { turn, adoptionCount } of groupedAdoptions) {
      if (turn < trajectoryStartTurn || turn > currentTurn) continue
      appendWeightSegment(lifecycle, event, anchorTurn, turn, mentionCount, eventDecayLambda)
      lifecycle.push({ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' })
      anchorTurn = turn
      mentionCount += adoptionCount
    }
    appendWeightSegment(lifecycle, event, anchorTurn, currentTurn, mentionCount, eventDecayLambda)
    segments.push({ certainty: 'known', points: lifecycle })
  } else if (canInterpolate) {
    let anchorPoint = originPoint
    let mentionCount = 1
    const visibleAdoptions = groupedAdoptions.filter(({ turn }) => turn >= trajectoryStartTurn && turn <= currentTurn)
    for (const { turn, adoptionCount } of visibleAdoptions) {
      if (anchorPoint && turn > anchorPoint.turn) {
        const incomplete: EventWeightTrajectoryPoint[] = [anchorPoint]
        appendWeightSegment(incomplete, event, anchorPoint.turn, turn, mentionCount, eventDecayLambda)
        incomplete.push({ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' })
        segments.push({ certainty: 'incomplete', points: incomplete })
      } else {
        segments.push({ certainty: 'known', points: [{ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' }] })
      }
      anchorPoint = { turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' }
      mentionCount += adoptionCount
    }
    if (anchorPoint && anchorPoint.turn <= currentTurn) {
      const latestIsReliable = effectiveAdoptions > 0
        && anchorPoint.turn === event.weight.lastAdoptedTurn
        && visibleAdoptions.at(-1)?.turn === event.weight.lastAdoptedTurn
      const tail: EventWeightTrajectoryPoint[] = [anchorPoint]
      appendWeightSegment(tail, event, anchorPoint.turn, currentTurn, latestIsReliable ? event.weight.mentionCount : mentionCount, eventDecayLambda)
      if (tail.length > 1) segments.push({ certainty: latestIsReliable ? 'known' : 'incomplete', points: tail })
    } else if (originPoint && originPoint.turn <= currentTurn) {
      const tail: EventWeightTrajectoryPoint[] = [originPoint]
      appendWeightSegment(tail, event, originPoint.turn, currentTurn, 1, eventDecayLambda)
      if (tail.length > 1) segments.push({ certainty: historyComplete ? 'known' : 'incomplete', points: tail })
      else segments.push({ certainty: 'known', points: [originPoint] })
    }
  } else if (originPoint) {
    segments.push({ certainty: 'known', points: [originPoint] })
  }

  const currentWeight = memoryWeightAt(event, currentTurn, eventDecayLambda)
  const lastSegment = segments.at(-1)
  if (!lastSegment || lastSegment.points.at(-1)?.turn !== currentTurn) {
    segments.push({ certainty: 'known', points: [{ turn: currentTurn, weight: currentWeight, kind: 'current', label: '当前' }] })
  } else if (lastSegment.points.at(-1)?.kind === 'sample') {
    lastSegment.points[lastSegment.points.length - 1] = { ...lastSegment.points[lastSegment.points.length - 1]!, weight: currentWeight, kind: 'current', label: '当前' }
  } else {
    segments.push({ certainty: 'known', points: [{ turn: currentTurn, weight: currentWeight, kind: 'current', label: '当前' }] })
  }
  const points = segments.flatMap(({ points: segmentPoints }) => segmentPoints)

  return {
    scale: 'conversation_turn',
    formedTurn,
    trajectoryStartTurn,
    formationTurnSource,
    currentTurn,
    currentWeight,
    effectiveAdoptions,
    floorWeight: event.weight.floorWeight,
    criticality: event.criticality,
    latestAdoptionTurn: effectiveAdoptions > 0 ? event.weight.lastAdoptedTurn : null,
    turnsSinceLatestAdoption: effectiveAdoptions > 0
      ? Math.max(0, currentTurn - event.weight.lastAdoptedTurn)
      : null,
    lastRetrievedAt: event.weight.lastRetrievedAt,
    recordedAdoptionTurns: adoptionTurns,
    historyComplete,
    adoptionHistoryComplete,
    adoptionHistory,
    segments,
    points,
    note: !canInterpolate
      ? '固定、封存或状态上限的变更轮次没有历史记录，因此仅显示当前真实权重。'
      : !historyComplete
        ? '旧版本未记录部分采纳的具体轮次；确定节点与区间照常显示，缺失区间仅作趋势连接。'
        : effectiveAdoptions > 0
          ? '采纳轮次来自真实使用回执。'
          : '尚未被 Agent 采纳。',
  }
}
