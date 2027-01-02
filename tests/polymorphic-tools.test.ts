import { describe, expect, it } from 'vitest'
import { registerMemoryTools } from '../src/tools.js'

function definitions() {
  const tools = new Map<string, any>()
  const ctx = { tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => {} } }, on: () => {} }
  const runtime = { dailyNotesEnabled: true, agentMemoryEnabled: true, graphEnabled: false,
    ensureSessionNamespace: async () => {}, namespaceFor: () => 'test' }
  registerMemoryTools(ctx as never, runtime as never)
  return tools
}

describe('polymorphic memory tools', () => {
  it('describes action-specific parameters', () => {
    const tools = definitions()
    const specs: Record<string, Record<string, string>> = {
      memory_write: { field: 'profile only', value: 'profile only; empty clears', id: 'update/forget only', workspace: 'update/forget only; create writes to current workspace', title: 'create/update only', content: 'create only', category: 'create only', summary: 'update only; create uses content', supersedesEventIds: 'create/update only', user_authorized: 'required=true for update/forget/profile and replacing create', reason: 'create/forget only' },
      memory_read: { id: 'topic/event/block only', target: 'block only; "L0" title, "L1" summary, "L2" key points, "L3" condensed, "L4" near-verbatim, "L5" full messages/tools, or "next".', scope: 'topics (all/current) or blocks (session/namespace/all) only', query: 'topics only', category: 'topics only', offset: 'topics/blocks only', limit: 'topics/blocks only', order: 'blocks only' },
      memory_search: { topic_id: 'events only', offset: 'events/experiences only', temporalIntent: 'events only', eventType: 'events only', participants: 'events only', scope: 'all/current; raw also supports namespace/session' },
      memory_daily: { query: 'read only', offset: 'read only', title: 'write only', content: 'write only', old_text: 'write edit only' },
    }
    for (const [name, fields] of Object.entries(specs)) for (const [field, description] of Object.entries(fields))
      expect(tools.get(name).parameters.properties[field].description, `${name}.${field}`).toBe(description)
  })

  it('reports the complete allowed fields for each action', async () => {
    const tools = definitions()
    const cases: Array<[string, object, string, string]> = [
      ['memory_write', { action: 'profile', workspace: 'x', summary: 'y' }, 'workspace, summary', 'action, field, value, user_authorized'],
      ['memory_write', { action: 'create', content: 'x', workspace: 'x', summary: 'y' }, 'workspace, summary', 'action, title, content, category, supersedesEventIds, reason, user_authorized'],
      ['memory_write', { action: 'update', content: 'x' }, 'content', 'action, id, workspace, title, summary, supersedesEventIds, user_authorized'],
      ['memory_write', { action: 'forget', content: 'x' }, 'content', 'action, id, workspace, reason, user_authorized'],
      ['memory_read', { action: 'topics', id: 'x' }, 'id', 'action, query, category, offset, limit, scope, workspace'],
      ['memory_read', { action: 'topic', query: 'x' }, 'query', 'action, id, workspace'],
      ['memory_read', { action: 'blocks', query: 'x' }, 'query', 'action, scope, offset, limit, order, workspace'],
      ['memory_read', { action: 'block', query: 'x' }, 'query', 'action, id, target, workspace'],
      ['memory_read', { action: 'event', query: 'x' }, 'query', 'action, id, workspace'],
      ['memory_search', { kind: 'raw', query: '', offset: 1 }, 'offset', 'kind, query, scope, workspace, limit'],
      ['memory_search', { kind: 'experiences', query: '', topic_id: 'x' }, 'topic_id', 'kind, query, scope, workspace, limit, offset'],
      ['memory_search', { kind: 'events', query: '', unexpected: 'x' }, 'unexpected', 'kind, query, scope, workspace, limit, offset, topic_id, temporalIntent, eventType, participants'],
      ['memory_daily', { action: 'read', title: 'x' }, 'title', 'action, date, query, offset'],
      ['memory_daily', { action: 'write', query: 'x' }, 'query', 'action, date, title, content, old_text'],
    ]
    for (const [name, args, unexpected, allowed] of cases) {
      const op = (args as { action?: string; kind?: string }).action ?? (args as { kind?: string }).kind
      await expect(tools.get(name).execute(args, { agent: { session: {} } })).rejects.toThrow(`Unsupported for ${name}(${op}): ${unexpected}. Allowed: ${allowed}.`)
    }
  })
})
