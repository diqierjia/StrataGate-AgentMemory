import { GRAPH_PROVENANCE_LIMIT, boundEffectiveGraphNodeView, graphTimeline, type EffectiveGraphNodeView } from './graph.js';
import { bm25Rank, normalizeSearchText, searchTokens, weightedSearchTokens } from './search.js';
import type { EventCard, GraphEdge, GraphFact, GraphNode, GraphNodeSearchResult } from './types.js';

interface GraphSearchInput {
  query: string;
  queryTokens: readonly string[];
  limit: number;
  views: readonly EffectiveGraphNodeView[];
  events: readonly EventCard[];
}

interface GraphMatchContext {
  queryTokens: readonly string[];
  queryParts: ReadonlySet<string>;
  endpoint: (nodeId: string, edge: GraphEdge) => string;
  eventStatus: ReadonlyMap<string, EventCard['status']>;
}

const dedupe = <T>(values: readonly T[]): T[] => [...new Set(values)];
const factValue = (fact: GraphFact): string =>
  Array.isArray(fact.value) ? fact.value.join(' ') : fact.value;
const factText = (fact: GraphFact): string => `${fact.key} ${factValue(fact)}`;
const tokenSet = (value: string): Set<string> => new Set(searchTokens(value));
const hasAny = (value: string, tokens: readonly string[]): boolean => {
  const available = tokenSet(value);
  return tokens.some((token) => available.has(token));
};

function matchRecords(
  view: EffectiveGraphNodeView, { queryTokens, queryParts, endpoint }: GraphMatchContext,
) {
  const { node } = view;
  const explicitFactKeys = dedupe([...view.currentFacts, ...view.historicalFacts].map(({ key }) => key))
    .filter((key) => queryParts.has(normalizeSearchText(key)));
  const knownFactKeyTokens = new Set(explicitFactKeys.flatMap(searchTokens));
  const queryKeyTokens = queryTokens.filter((token) => knownFactKeyTokens.has(token));
  const valueQueryTokens = queryTokens.filter((token) => !knownFactKeyTokens.has(token));
  const factMatchesFor = (facts: readonly GraphFact[]): GraphFact[] => {
    if (queryKeyTokens.length === 0) return facts.filter((fact) => hasAny(factText(fact), queryTokens));
    return facts.filter((fact) => hasAny(fact.key, queryKeyTokens)
      && (valueQueryTokens.length === 0 || hasAny(factValue(fact), valueQueryTokens)));
  };
  let currentFacts = factMatchesFor(view.currentFacts);
  let historicalFacts = factMatchesFor(view.historicalFacts);
  const edgeMatches = (edge: GraphEdge, supportingFacts: readonly GraphFact[]): boolean => {
    if (queryKeyTokens.length === 0) return hasAny(endpoint(node.id, edge), queryTokens);
    return supportingFacts.length > 0
      && hasAny(endpoint(node.id, edge), valueQueryTokens.length > 0 ? valueQueryTokens : queryTokens);
  };
  let currentEdges = view.currentEdges.filter((edge) => edgeMatches(edge, currentFacts));
  let historicalEdges = view.historicalEdges.filter((edge) => edgeMatches(edge, historicalFacts));
  if (queryKeyTokens.length === 0) {
    const overlap = (value: string): number => {
      const available = tokenSet(value);
      return queryTokens.filter((token) => available.has(token)).length;
    };
    const scoredFacts = [...currentFacts, ...historicalFacts].map((fact) => [fact.id, overlap(factText(fact))] as const);
    const scoredEdges = [...currentEdges, ...historicalEdges].map((edge) => [edge.id, overlap(endpoint(node.id, edge))] as const);
    const best = Math.max(0, ...scoredFacts.map(([, score]) => score), ...scoredEdges.map(([, score]) => score));
    const bestFacts = new Set(scoredFacts.filter(([, score]) => score === best).map(([id]) => id));
    const bestEdges = new Set(scoredEdges.filter(([, score]) => score === best).map(([id]) => id));
    currentFacts = currentFacts.filter(({ id }) => bestFacts.has(id));
    historicalFacts = historicalFacts.filter(({ id }) => bestFacts.has(id));
    currentEdges = currentEdges.filter(({ id }) => bestEdges.has(id));
    historicalEdges = historicalEdges.filter(({ id }) => bestEdges.has(id));
  }
  return { currentFacts, historicalFacts, currentEdges, historicalEdges };
}

function matchDetails(node: GraphNode, view: EffectiveGraphNodeView, context: GraphMatchContext) {
  const { queryTokens, eventStatus } = context;
  const { currentFacts, historicalFacts, currentEdges, historicalEdges } = matchRecords(view, context);
  const metadataFields: Array<readonly [string, string]> = [
    ['name', node.name],
    ['aliases', node.aliases.join(' ')],
    ['tags', (node.tags ?? []).join(' ')],
    ['type', node.type],
  ];
  const metadataMatches = metadataFields.filter(([, value]) => hasAny(value, queryTokens)).map(([field]) => field);
  const matchedMetadataEventIds = node.metadataProvenance
    ? dedupe([
      ...(metadataMatches.includes('name') ? (node.metadataProvenance.name ?? []) : []),
      ...(node.metadataProvenance.aliases ?? []).filter(({ value }) => hasAny(value, queryTokens)).flatMap(({ sourceEventIds }) => sourceEventIds),
      ...(node.metadataProvenance.tags ?? []).filter(({ value }) => hasAny(value, queryTokens)).flatMap(({ sourceEventIds }) => sourceEventIds),
      ...(metadataMatches.includes('type') ? [...view.currentNodeEventIds, ...view.historicalNodeEventIds] : []),
    ])
    : metadataMatches.length > 0 ? dedupe([...view.currentNodeEventIds, ...view.historicalNodeEventIds]) : [];
  const metadataCurrentHit = matchedMetadataEventIds.some((id) => eventStatus.get(id) === 'active');
  const metadataHistoricalHit = matchedMetadataEventIds.some((id) => eventStatus.get(id) === 'superseded');
  const currentRecordHit = currentFacts.length > 0 || currentEdges.length > 0;
  const historicalRecordHit = historicalFacts.length > 0 || historicalEdges.length > 0;
  const hasRecordHit = currentRecordHit || historicalRecordHit;
  // Entity metadata selects the node, but once a fact/endpoint provides the
  // semantic match it must not manufacture a second temporal-state hit.
  const currentHit = currentRecordHit || (!hasRecordHit && metadataMatches.length > 0 && metadataCurrentHit);
  const historicalHit = historicalRecordHit || (!hasRecordHit && metadataMatches.length > 0 && metadataHistoricalHit);
  const relationMatches = [...view.currentEdges, ...view.historicalEdges]
    .some((edge) => hasAny(edge.relation, queryTokens));
  const matchedFields = [
    ...metadataMatches,
    ...(currentFacts.length > 0 ? ['currentFacts'] : []),
    ...(historicalFacts.length > 0 ? ['historicalFacts'] : []),
    ...(currentEdges.length > 0 ? ['currentEdgeEndpoints'] : []),
    ...(historicalEdges.length > 0 ? ['historicalEdgeEndpoints'] : []),
    ...(relationMatches ? ['relations'] : []),
  ];
  return {
    view, currentFacts, historicalFacts, currentEdges, historicalEdges,
    metadataMatches, matchedMetadataEventIds, currentHit, historicalHit, matchedFields,
  };
}

function searchResult(
  node: GraphNode, score: number, details: ReturnType<typeof matchDetails>, events: readonly EventCard[],
): GraphNodeSearchResult {
  const matchedEventIds = dedupe([
    ...details.currentFacts.flatMap(({ sourceEventIds }) => sourceEventIds),
    ...details.historicalFacts.flatMap(({ sourceEventIds }) => sourceEventIds),
    ...details.currentEdges.flatMap(({ sourceEventIds }) => sourceEventIds),
    ...details.historicalEdges.flatMap(({ sourceEventIds }) => sourceEventIds),
  ]);
  const historicalKeys = new Set(details.historicalFacts.map(({ key }) => key));
  const historicalRelations = new Set(details.historicalEdges.map(({ relation }) => relation));
  const currentContextFacts = details.view.currentFacts.filter(({ key }) => historicalKeys.has(key));
  const currentContextEdges = details.view.currentEdges.filter(({ relation }) => historicalRelations.has(relation));
  const currentContextEventIds = dedupe([
    ...currentContextFacts.flatMap(({ sourceEventIds }) => sourceEventIds),
    ...currentContextEdges.flatMap(({ sourceEventIds }) => sourceEventIds),
  ]);
  const nameEventIds = node.metadataProvenance?.name ?? [];
  const metadataCandidates = dedupe([...details.matchedMetadataEventIds, ...nameEventIds]);
  const metadataOnly = matchedEventIds.length === 0 && details.metadataMatches.length > 0;
  const hasVisibleLegacyMetadata = !node.metadataProvenance
    && Boolean(node.name || node.aliases.length > 0 || (node.tags?.length ?? 0) > 0);
  const legacyMetadataEventIds = hasVisibleLegacyMetadata
    ? dedupe([...details.view.currentNodeEventIds, ...details.view.historicalNodeEventIds])
    : [];
  const recordPriority = dedupe([
    ...matchedEventIds,
    ...currentContextEventIds,
  ]);
  const legacyMetadataFits = node.metadataProvenance !== undefined || !hasVisibleLegacyMetadata
    || dedupe([...recordPriority, ...legacyMetadataEventIds]).length <= GRAPH_PROVENANCE_LIMIT;
  const legacyMetadataNotExpanded = hasVisibleLegacyMetadata && !legacyMetadataFits;
  const prioritized = node.metadataProvenance
    ? dedupe([
      ...matchedEventIds,
      ...(metadataOnly ? metadataCandidates : []),
      ...currentContextEventIds,
      ...(!metadataOnly ? metadataCandidates : []),
    ])
    : recordPriority;
  const provenanceEventIds = dedupe([
    ...prioritized,
    ...(legacyMetadataFits ? legacyMetadataEventIds : []),
  ]).slice(0, GRAPH_PROVENANCE_LIMIT);
  const evidenceIds = new Set(provenanceEventIds);
  const boundedView = boundEffectiveGraphNodeView(details.view, evidenceIds, {
    preserveLegacyMetadata: legacyMetadataNotExpanded,
  });
  const bounded = <T extends GraphFact | GraphEdge>(record: T): T | null => {
    const sourceEventIds = record.sourceEventIds.filter((id) => evidenceIds.has(id));
    return sourceEventIds.length > 0 ? { ...record, sourceEventIds } : null;
  };
  const matchType = details.currentHit && details.historicalHit
    ? 'both'
    : details.historicalHit ? 'historical' : 'current';
  return {
    node: boundedView.node,
    score,
    matchedFields: details.matchedFields,
    matchReason: `Meaningful ${matchType} match in ${details.matchedFields.join(', ')}; relation text is ranking-only.`,
    matchType,
    currentFacts: dedupe([...details.currentFacts, ...currentContextFacts]).flatMap((record) => bounded(record) ?? []),
    historicalFacts: details.historicalFacts.flatMap((record) => bounded(record) ?? []),
    currentEdges: dedupe([...details.currentEdges, ...currentContextEdges]).flatMap((record) => bounded(record) ?? []),
    historicalEdges: details.historicalEdges.flatMap((record) => bounded(record) ?? []),
    provenanceEventIds,
    ...(legacyMetadataNotExpanded ? { metadataEvidenceStatus: 'not_expanded' } : {}),
    timeline: graphTimeline(provenanceEventIds, events),
  };
}

export function searchGraphNodeViews({ query, queryTokens, limit, views, events }: GraphSearchInput): GraphNodeSearchResult[] {
  const viewById = new Map(views.map((view) => [view.node.id, view]));
  const endpoint = (nodeId: string, edge: GraphEdge): string => {
    const otherId = edge.fromNodeId === nodeId ? edge.toNodeId : edge.fromNodeId;
    const other = viewById.get(otherId)?.node;
    return other ? `${other.name} ${other.aliases.join(' ')}` : '';
  };
  const candidates = views.map(({ node }) => node);
  const ranked = bm25Rank(candidates, query, (node) => {
    const view = viewById.get(node.id)!;
    return weightedSearchTokens([
      [node.name, 6],
      [node.aliases.join(' '), 5],
      [(node.tags ?? []).join(' '), 5],
      [node.type, 2],
      [view.currentFacts.map(factText).join(' '), 4],
      [view.historicalFacts.map(factText).join(' '), 2],
      [view.currentEdges.map((edge) => endpoint(node.id, edge)).join(' '), 4],
      [view.historicalEdges.map((edge) => endpoint(node.id, edge)).join(' '), 2],
      [[...view.currentEdges, ...view.historicalEdges].map(({ relation }) => relation).join(' '), 1],
    ]);
  });
  const maxResults = Math.trunc(Math.max(1, Math.min(20, limit)));
  if (!ranked.length || !maxResults) return [];
  const context: GraphMatchContext = {
    queryTokens, endpoint,
    queryParts: new Set(normalizeSearchText(query).split(/[^\p{Letter}\p{Number}_]+/gu).filter(Boolean)),
    eventStatus: new Map(events.map((event) => [event.id, event.status])),
  };
  const results: GraphNodeSearchResult[] = [];
  for (const { item: node, score } of ranked) {
    const details = matchDetails(node, viewById.get(node.id)!, context);
    if (!details.currentHit && !details.historicalHit) continue;
    results.push(searchResult(node, score, details, events));
    if (results.length === maxResults) break;
  }
  return results;
}
