import { eventDuplicateStructuralCompatible } from './event-duplicates.js';
import { normalizeEventTemporal } from './events.js';
import { searchTokens, type RankedItem } from './search.js';
import type { EventCard, EventCardInput } from './types.js';

interface EventDocument {
  fields: Array<readonly [string, number]>;
  frequencies: ReadonlyMap<string, number>;
  length: number;
  duplicateTitleSummary: string;
  duplicateTokens: ReadonlySet<string>;
}

/** Incremental lexical indexes shared by ranking and duplicate discovery. */
export class EventSearchCache {
  private readonly documents = new Map<string, EventDocument>();
  readonly postings = new Map<string, Set<string>>();
  readonly duplicatePostings = new Map<string, Set<string>>();

  clear(): void {
    this.documents.clear();
    this.postings.clear();
    this.duplicatePostings.clear();
  }

  remove(id: string): void {
    const previous = this.documents.get(id);
    if (!previous) return;
    for (const [index, terms] of [[this.postings, previous.frequencies.keys()], [this.duplicatePostings, previous.duplicateTokens]] as const) {
      for (const term of terms) {
        const ids = index.get(term);
        ids?.delete(id);
        if (ids?.size === 0) index.delete(term);
      }
    }
    this.documents.delete(id);
  }

  document(event: EventCard): EventDocument {
    const temporal = normalizeEventTemporal(event.temporal);
    const fields: EventDocument['fields'] = [
      [event.title, 4], [event.summary, 3], [event.tags.join(' '), 2], [event.quotes.join(' '), 2],
      [(temporal.participants ?? []).join(' '), 5], [temporal.eventType ?? '', 5], [temporal.originalText ?? '', 4],
      [`${temporal.happenedStart ?? ''} ${temporal.happenedEnd ?? ''}`, 4],
    ];
    const previous = this.documents.get(event.id);
    if (previous && fields.every(([value], index) => value === previous.fields[index]![0])) return previous;
    this.remove(event.id);
    const frequencies = new Map<string, number>();
    let length = 0;
    for (const [value, weight] of fields) {
      for (const term of searchTokens(value)) {
        length += weight;
        frequencies.set(term, (frequencies.get(term) ?? 0) + weight);
      }
    }
    const duplicateTitleSummary = `${event.title} ${event.summary}`;
    const duplicateTokens = new Set(searchTokens(duplicateTitleSummary));
    const result = { fields, frequencies, length, duplicateTitleSummary, duplicateTokens };
    this.documents.set(event.id, result);
    for (const [index, terms] of [[this.postings, frequencies.keys()], [this.duplicatePostings, duplicateTokens]] as const) {
      for (const term of terms) {
        let ids = index.get(term);
        if (!ids) index.set(term, ids = new Set());
        ids.add(event.id);
      }
    }
    return result;
  }

  sync(events: readonly EventCard[]): void {
    const ids = new Set(events.map(({ id }) => id));
    for (const id of this.documents.keys()) if (!ids.has(id)) this.remove(id);
    for (const event of events) this.document(event);
  }

  rankBm25(candidates: readonly EventCard[], query: string): Array<RankedItem<EventCard>> {
    const terms = new Set(searchTokens(query));
    if (!terms.size || !candidates.length) return [];
    const pool = new Map<string, EventCard>();
    let totalLength = 0;
    for (const event of candidates) {
      pool.set(event.id, event);
      totalLength += this.document(event).length;
    }
    const averageLength = totalLength / candidates.length || 1;
    const matched = new Set<string>();
    const df = new Map<string, number>();
    for (const term of terms) {
      let count = 0;
      for (const id of this.postings.get(term) ?? []) if (pool.has(id)) { count++; matched.add(id); }
      df.set(term, count);
    }
    const result: Array<RankedItem<EventCard>> = [];
    for (const id of matched) {
      const item = pool.get(id)!;
      const { length, frequencies } = this.documents.get(id)!;
      let score = 0;
      for (const term of terms) {
        const frequency = frequencies.get(term) ?? 0;
        if (!frequency) continue;
        const count = df.get(term) ?? 0;
        const idf = Math.log(1 + (candidates.length - count + 0.5) / (count + 0.5));
        score += idf * ((frequency * 2.2) / (frequency + 1.2 * (1 - 0.75 + 0.75 * length / averageLength)));
      }
      if (score > 0) result.push({ item, score });
    }
    return result.sort((left, right) => right.score - left.score || left.item.id.localeCompare(right.item.id));
  }

  findDuplicateCandidates(candidate: EventCardInput, pool: readonly EventCard[]): Array<{ event: EventCard; similarity: number }> {
    const order = new Map<string, number>();
    const byId = new Map<string, EventCard>();
    for (const [index, event] of pool.entries()) {
      this.document(event);
      order.set(event.id, index);
      byId.set(event.id, event);
    }
    const tokens = new Set(searchTokens(`${candidate.title} ${candidate.summary}`));
    const shared = new Map<string, number>();
    for (const token of tokens) for (const id of this.duplicatePostings.get(token) ?? []) {
      if (byId.has(id)) shared.set(id, (shared.get(id) ?? 0) + 1);
    }
    const result: Array<{ event: EventCard; similarity: number }> = [];
    for (const [id, count] of shared) {
      const event = byId.get(id)!;
      if (count < 3 || event.status !== 'active' || !eventDuplicateStructuralCompatible(candidate, event)) continue;
      const similarity = count / (tokens.size + this.documents.get(id)!.duplicateTokens.size - count);
      if (similarity >= 0.8) result.push({ event, similarity });
    }
    return result.sort((a, b) => b.similarity - a.similarity || order.get(a.event.id)! - order.get(b.event.id)!);
  }
}
