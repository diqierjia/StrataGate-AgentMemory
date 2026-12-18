import { describe, expect, it, vi } from 'vitest';
import { StrataGate, type GraphEdge, type GraphNode, type GraphRuntimePolicy } from '../src/index.js';

async function searchFixture(graphPolicy?: () => GraphRuntimePolicy) {
  const memory = StrataGate.inMemory({ graphEnabled: true, blockTurnSize: 1, ...(graphPolicy && { graphPolicy }) });
  await memory.appendTurn({ user: 'graph search', assistant: 'stored' });
  const block = memory.listBlocks()[0]!;
  const addEvent = (id: string) => memory.addEvent({
    id, title: id, summary: id, sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
  });
  const event = await addEvent('evt_current');
  const record = {
    status: 'active' as const, confidence: 1, sourceEventIds: [event.id],
    createdAt: event.createdAt, updatedAt: event.updatedAt,
  };
  const addNode = (id: string, name: string, aliases: string[] = []) => {
    const node: GraphNode = { ...record, id, name, aliases, type: 'tool', currentState: '', facts: [] };
    (memory.listGraphNodes() as GraphNode[]).push(node);
    return node;
  };
  return { memory, addEvent, addNode, record };
}

describe('graph node search', () => {
  it('checks the live graph policy and skips Event reads for disabled or tokenless queries', async () => {
    let enabled = true;
    const { memory, addNode } = await searchFixture(() => ({ enabled, paused: false, epoch: 1 }));
    addNode('node_visible', 'needle');
    const reads = vi.spyOn(memory, 'listAllEvents');
    enabled = false;
    expect(await memory.searchGraphNodes('needle')).toEqual([]);
    enabled = true;
    expect(await memory.searchGraphNodes('  …！？  ')).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
    expect(await memory.searchGraphNodes('needle')).toHaveLength(1);
  });

  it('orders tied scores by id before applying the default and clamped limits', async () => {
    const { memory, addNode } = await searchFixture();
    const ids = Array.from({ length: 22 }, (_, index) => `node_${index + 10}`);
    for (const id of [...ids].reverse()) addNode(id, 'needle');
    const search = async (limit?: number) =>
      (await memory.searchGraphNodes('needle', limit)).map(({ node }) => node.id);
    expect(await search()).toEqual(ids.slice(0, 8));
    expect(await search(0)).toEqual(ids.slice(0, 1));
    expect(await search(99)).toEqual(ids.slice(0, 20));
    expect(memory.listGraphNodes().map(({ id }) => id)).toEqual([...ids].reverse());
  });

  it('filters relation-only hits before limiting and ranks a name above an equally long alias', async () => {
    const { memory, addNode, record } = await searchFixture();
    addNode('node_alias', 'other', ['needle']);
    addNode('node_name', 'needle', ['other']);
    addNode('node_left', 'left');
    addNode('node_right', 'right');
    (memory.listGraphEdges() as GraphEdge[]).push({
      ...record, id: 'edge', fromNodeId: 'node_left', toNodeId: 'node_right', relation: 'needle '.repeat(32),
    });
    const results = await memory.searchGraphNodes('NEEDLE needle', 2);
    expect(results.map(({ node, matchedFields }) => [node.id, matchedFields])).toEqual([
      ['node_name', ['name']], ['node_alias', ['aliases']],
    ]);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
  });

  it('keeps the strongest array-valued match historical and includes current context after its evidence', async () => {
    const { memory, addEvent, addNode, record } = await searchFixture();
    const previous = await addEvent('evt_previous');
    previous.status = 'superseded';
    const node = addNode('node_tools', 'alpha');
    node.facts.push(
      { ...record, id: 'current', key: 'stack', value: ['alpha', 'gamma'] },
      { ...record, id: 'previous', key: 'stack', value: ['alpha', 'beta'], sourceEventIds: [previous.id] },
    );
    const [result] = await memory.searchGraphNodes('alpha beta');
    expect(result).toMatchObject({
      matchType: 'historical', matchedFields: ['name', 'historicalFacts'],
      currentFacts: [{ id: 'current' }], historicalFacts: [{ id: 'previous', status: 'superseded' }],
      provenanceEventIds: [previous.id, 'evt_current'],
      timeline: [{ id: previous.id }, { id: 'evt_current' }],
    });
    expect(node.facts[1]!.status).toBe('active');
  });
});
