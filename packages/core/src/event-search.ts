import { searchTokens } from './search.js';
import type { EventCard } from './types.js';

interface EventDocument {
  fields: Array<readonly [string, number]>;
  frequencies: ReadonlyMap<string, number>;
  length: number;
  size: number;
}

export class EventSearchCache {
  private readonly documents = new Map<string, EventDocument>();
  private used = 0;

  constructor(private readonly capacity = 2_000_000) {}

  clear(): void {
    this.documents.clear();
    this.used = 0;
  }

  remove(id: string): void {
    const previous = this.documents.get(id);
    if (!previous) return;
    this.documents.delete(id);
    this.used -= previous.size;
  }

  document(event: EventCard): EventDocument {
    const fields: EventDocument['fields'] = [
      [event.title, 4],
      [event.summary, 3],
      [event.tags.join(' '), 2],
      [event.quotes.join(' '), 2],
      [(event.temporal.participants ?? []).join(' '), 5],
      [event.temporal.eventType ?? '', 5],
      [event.temporal.originalText ?? '', 4],
      [`${event.temporal.happenedStart ?? ''} ${event.temporal.happenedEnd ?? ''}`, 4],
    ];
    const previous = this.documents.get(event.id);
    if (previous && fields.every(([value], index) => value === previous.fields[index]![0])) return previous;
    this.remove(event.id);
    const frequencies = new Map<string, number>();
    let length = 0;
    let size = 64 + event.id.length;
    for (const [value, weight] of fields) {
      size += value.length;
      for (const term of searchTokens(value)) {
        length += weight;
        const count = frequencies.get(term) ?? 0;
        if (!count) size += 6 + term.length;
        frequencies.set(term, count + weight);
      }
    }
    const result = { fields, frequencies, length, size };
    if (this.used + size <= this.capacity) {
      this.documents.set(event.id, result);
      this.used += size;
    }
    return result;
  }
}
