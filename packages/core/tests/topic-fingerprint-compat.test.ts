import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { StrataGate } from '../src/index.js';
import { normalizeEventTemporal } from '../src/events.js';
import { legacyMemoryTopicEventFingerprint, memoryTopicEventFingerprint } from '../src/topics.js';
import type { EventCard } from '../src/types.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item)]));
}

function original(event: EventCard, legacy: boolean): string {
  const { weight: _weight, updatedAt: _updated, formedTurn: _formed, ...rest } = event;
  const semantic = { ...rest } as Record<string, unknown>;
  if (!legacy) for (const key of ['quotes', 'quotesOrigin', 'sourceMessageIds', 'extractorVersion']) delete semantic[key];
  const { participantNodeIds: _nodes, ...temporal } = normalizeEventTemporal(event.temporal);
  return createHash('sha256').update(JSON.stringify(canonical({ ...semantic, temporal })) ?? 'undefined').digest('hex');
}

it('preserves legacy canonical bytes and detects in-place nested changes', async () => {
  const memory = StrataGate.inMemory({ blockTurnSize: 1 });
  try {
    const block = (await memory.appendTurn({ user: '中文', assistant: 'English' }, { deferDerivation: true })).sealedBlock!;
    const event = await memory.addEvent({ title: '中 "English"', summary: '摘要', sourceBlockId: block.id,
      sourceMessageIds: [block.l5Raw[0]!.id] });
    Object.assign(event, { custom: { z: '末', A: ['引号"', null], a: { 'é': 1, e: 2, '_': 3 } } });
    event.temporal = { participants: ['张三', 'A'], originalText: '明天' };
    Object.assign(event, JSON.parse('{"__proto__":{"汉字\\\"键":{"slash\\\\key":true}},"奇\\n键":{"deep":[{"x":1}]}}'));
    Object.defineProperty(event, '__proto__', { value: { nested: ['原文', '\\'] }, enumerable: true, configurable: true });
    const before = memoryTopicEventFingerprint(event);
    (event as unknown as { custom: { a: { e: number } } }).custom.a.e = 42;
    expect(memoryTopicEventFingerprint(event)).not.toBe(before);
    for (let i = 0; i < 3; i++) {
      expect(memoryTopicEventFingerprint(event)).toBe(original(event, false));
      expect(legacyMemoryTopicEventFingerprint(event)).toBe(original(event, true));
      event.temporal.participants!.push(`变更${i}`);
    }
  } finally { await memory.close(); }
});
