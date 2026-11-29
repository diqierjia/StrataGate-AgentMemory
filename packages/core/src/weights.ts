import type { MemoryCriticality, MemoryStatus, MemoryWeight } from './types.js';

export const DEFAULT_EVENT_DECAY_LAMBDA = 0.015;
const REHEARSAL_FACTOR = 1.5;

export function criticalityFloor(criticality: MemoryCriticality): number {
  if (criticality === 'safety') return 1;
  if (criticality === 'identity') return 0.9;
  if (criticality === 'preference') return 0.3;
  return 0;
}

export function memoryWeightAt(
  memory: { weight: MemoryWeight; status?: MemoryStatus },
  currentTurn: number,
  baseDecay = DEFAULT_EVENT_DECAY_LAMBDA,
): number {
  if (memory.status === 'forgotten' || memory.status === 'archived') return 0;
  const elapsed = Number.isFinite(currentTurn) && Number.isFinite(memory.weight.lastAdoptedTurn)
    ? Math.max(0, currentTurn - memory.weight.lastAdoptedTurn)
    : 0;
  const mentionCount = Number.isFinite(memory.weight.mentionCount) && memory.weight.mentionCount >= 1
    ? memory.weight.mentionCount
    : 1;
  const decay = Number.isFinite(baseDecay) && baseDecay >= 0 ? baseDecay : DEFAULT_EVENT_DECAY_LAMBDA;
  const lambda = decay / (1 + REHEARSAL_FACTOR * Math.log(mentionCount));
  const floorWeight = Number.isFinite(memory.weight.floorWeight)
    ? Math.min(1, Math.max(0, memory.weight.floorWeight))
    : 0;
  const decayed = Math.max(floorWeight, Math.exp(-lambda * elapsed));
  const forcedCap = memory.weight.forcedCap !== null && Number.isFinite(memory.weight.forcedCap)
    ? Math.min(1, Math.max(0, memory.weight.forcedCap))
    : null;
  const capped = forcedCap === null ? decayed : Math.min(decayed, forcedCap);
  return memory.weight.pinned ? 1 : capped;
}
