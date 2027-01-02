import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { defineTool as hostDefineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { DailyNotesScope, DefaultSearchScope } from './config.js'
import type { StrataGateRuntime } from './runtime.js'
import type {} from '@deepseek-ai/dsh-tools'
import { toLosslessJson } from './lossless-json.js'
import { AGENT_FEEDBACK_ENABLED } from './feedback-policy.js'

const defineTool = ((definition: { execute: (...args: any[]) => unknown }) => (hostDefineTool as (options: any) => any)({
  ...definition,
  execute: async (...args: any[]) => toLosslessJson(await definition.execute(...args)),
})) as typeof hostDefineTool

// Email draft preparation is independent of archived GitHub navigation.
export { AGENT_FEEDBACK_ENABLED } from './feedback-policy.js'

const SEARCH_RESULT_GUIDANCE = ' Read retrievalStatus and retrievalHint: scope_empty applies only to this search scope; no_match means this query found no match; unknown means scope availability could not be determined. An empty result never proves a memory was never recorded. 不得把空结果表述成“没有这条记忆”或“你没说过”。检索异常按工具错误处理，不是正常空结果。状态提示不是事实证据，不得采用或强化。'

const jsonOutput = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown): ContentBlock[] => [{
    type: 'text',
    text: JSON.stringify(value, null, 2),
  }],
}

function sessionOf(exec: ToolRunContext): Session {
  if (!exec.agent) throw new Error('StrataGate tools require an active DSH agent session')
  return exec.agent.session
}

export function registerMemoryTools(ctx: Context, runtime: StrataGateRuntime): void {
  if (AGENT_FEEDBACK_ENABLED) ctx.tools.register(defineTool({
    name: 'feedback_prepare',
    description: 'This tool is provided by the StrataGate plugin. 整理 StrataGate 插件的故障、使用疑问和改进建议，生成本地邮件反馈草稿并自动附带运行摘要。用户直接要求可调用；主动建议须先获同意。依据当前会话事实填写，未知留空，去除凭据。省略字段保留原值，空字符串或空数组清空；新问题传 new_draft=true。成功后说明草稿在本地、邮件尚未发送，并将 feedbackUrl 显示为“打开反馈草稿”链接，供用户检查后手动发邮件。',
    parameters: {
      new_draft: { type: 'boolean', description: '新问题为 true；修改已有草稿时省略。' },
      title: { type: 'string', description: '简短问题标题。' },
      description: { type: 'string', description: '已知问题、建议或疑问。' },
      reproduction: { type: 'array', items: { type: 'string' }, description: '实际发生过的复现步骤。' },
      expected: { type: 'string', description: '已知预期结果。' },
      actual: { type: 'string', description: '实际观察到的结果。' },
      error_context: { type: 'string', description: '当前会话的相关错误；本地诊断由程序自动补充。' },
    },
    output: jsonOutput,
    execute: async (args, exec) => runtime.prepareFeedback(sessionOf(exec), {
      ...(args.new_draft !== undefined ? { newDraft: args.new_draft } : {}),
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.reproduction !== undefined ? { reproduction: args.reproduction } : {}),
      ...(args.expected !== undefined ? { expected: args.expected } : {}),
      ...(args.actual !== undefined ? { actual: args.actual } : {}),
      ...(args.error_context !== undefined ? { errorContext: args.error_context } : {}),
    }) as never,
  }))

  if (AGENT_FEEDBACK_ENABLED) ctx.tools.register(defineTool({
    name: 'stratagate_diagnostics',
    description: 'This tool is provided by the StrataGate plugin. 只读查询 StrataGate 插件当前记忆空间的运行诊断：近期失败、任务状态、耗时、Token 用量与采集覆盖度。默认给摘要；用返回的诊断 id 读取脱敏错误详情，offset 分页。用于排查或回应用户疑问；反馈草稿会自动附带摘要。',
    parameters: {
      id: { type: 'string', description: '摘要中返回的诊断 ID；提供时读取该条详情。' },
      offset: { type: 'integer', description: '使用返回的 nextOffset 继续读取近期异常。' },
    },
    output: jsonOutput,
    execute: async (args, exec) => {
      const session = sessionOf(exec)
      await runtime.ensureSessionNamespace(session)
      return runtime.diagnosticReport(runtime.namespaceFor(session), {
        ...(args.id !== undefined ? { id: args.id, details: true } : {}),
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
      }) as never
    },
  }))
  const syncRetrievalTools = registerRetrievalTools(ctx, runtime)

  const createGraphDefinitions = (searchScope: DefaultSearchScope) => [defineTool({
    name: 'memory_search_graph',
    description: (searchScope === 'current'
      ? 'This tool is provided by the StrataGate plugin. Search the Event-backed Knowledge Graph in the current workspace by default; results are grouped by workspace. Use scope=all or workspace to widen. Results distinguish current and historical information; rankScore is ranking only.'
      : 'This tool is provided by the StrataGate plugin. Search the Event-backed Knowledge Graph across workspaces by default; results are grouped by workspace. Use scope=current or workspace to narrow. Results distinguish current and historical information; rankScore is ranking only.') + SEARCH_RESULT_GUIDANCE,
    parameters: {
      query: { type: 'string', required: true },
      limit: { type: 'integer', description: 'Maximum results, 1-20.' },
      scope: { type: 'string', enum: ['all', 'current'] as const },
      workspace: { type: 'string', description: '工作区名称或 namespace。' },
    },
    output: jsonOutput,
    execute: async (args, exec) => runtime.searchGraph(sessionOf(exec), args.query, args.limit ?? 8, { scope: args.scope, workspace: args.workspace }) as never,
  }), defineTool({
    name: 'memory_expand_graph_node',
    description: 'This tool is provided by the StrataGate plugin. Expand one Knowledge Graph node through the same Event-authoritative view as search: dynamic current state, marked disputed records, retrievable history, and bounded supporting Event evidence. Forgotten or archived Event provenance is never exposed.',
    parameters: { id: { type: 'string', required: true }, workspace: { type: 'string' } },
    output: jsonOutput,
    execute: async (args, exec) => runtime.expandGraphNode(sessionOf(exec), args.id, args.workspace) as never,
  }), defineTool({
    name: 'memory_expand_element',
    description: 'This tool is provided by the StrataGate plugin. Expand an Element card, optionally as it was at an ISO date.',
    parameters: {
      workspace: { type: 'string', description: '工作区名称或 namespace。' },
      id: { type: 'string', required: true },
      at: { type: 'string' },
    },
    output: jsonOutput,
    execute: async (args, exec) => runtime.expandElement(sessionOf(exec), args.id, args.at, args.workspace) as never,
  })]
  let graphDisposers: Array<() => void> = []
  let graphSearchScope: DefaultSearchScope | undefined
  const syncGraphTools = () => {
    const scope: DefaultSearchScope = runtime.defaultSearchScope ?? 'all'
    if (runtime.graphEnabled === false) {
      for (const dispose of graphDisposers) dispose?.()
      graphDisposers = []
      graphSearchScope = undefined
    } else if (!graphDisposers.length || graphSearchScope !== scope) {
      for (const dispose of graphDisposers) dispose?.()
      graphDisposers = createGraphDefinitions(scope).map(definition => ctx.tools.register(definition))
      graphSearchScope = scope
    }
  }
  syncGraphTools()
  runtime.onGraphAvailabilityChanged?.(syncGraphTools)
  const syncWritingTools = registerWritingTools(ctx, runtime)
  const syncScopeTools = () => {
    syncRetrievalTools()
    syncGraphTools()
    syncWritingTools()
  }
  runtime.onToolConfigChanged?.(syncScopeTools)
  ctx.on?.('system-prompt/assemble', async (_assembly, _context, next) => {
    syncScopeTools()
    return next()
  })
}

function requireField<Value>(value: Value | undefined, field: string): Value {
  if (value === undefined) throw new Error(`Missing ${field} for this operation.`)
  return value
}

function checkFields(args: object, allowed: string[], operation: string, complete: string[]): void {
  const unexpected = Object.entries(args).filter(([key, value]) => value !== undefined && !allowed.includes(key)).map(([key]) => key)
  if (unexpected.length) throw new Error(`Unsupported for ${operation}: ${unexpected.join(', ')}. Allowed: ${complete.join(', ')}.`)
}

function registerRetrievalTools(ctx: Context, runtime: StrataGateRuntime): () => void {
  const registerSearchTool = (searchScope: DefaultSearchScope) => ctx.tools.register(defineTool({
    name: 'memory_search',
    description: (searchScope === 'current'
      ? 'This tool is provided by the StrataGate plugin. Search the current workspace by default; use scope=all or workspace to search other workspaces. events: facts and decisions, topic and time filters. unmatchedFilters identifies unmet conditions; participants are actual participants. temporalIntent orders by sourceTime (see sourceTimeBasis); rankScore is relevance only. experiences: proven methods, verify applicability. raw: archived messages, supports session and namespace, no offset.'
      : 'This tool is provided by the StrataGate plugin. Search across workspaces by default. events: facts and decisions, topic and time filters. unmatchedFilters identifies unmet conditions; participants are actual participants. temporalIntent orders by sourceTime (see sourceTimeBasis); rankScore is relevance only. experiences: proven methods, verify applicability. raw: archived messages, supports session and namespace, no offset.') + ' Markdown chapter topic_id limits events to cited anchors; omit topic_id to search all events by keyword.' + SEARCH_RESULT_GUIDANCE,
    parameters: {
      kind: { type: 'string', enum: ['events', 'experiences', 'raw'] as const, required: true },
      query: { type: 'string', required: true, description: 'Use names, versions, decisions or outcomes. May be empty to browse topic_id.' },
      topic_id: { type: 'string', description: 'events only' },
      offset: { type: 'integer', description: 'events/experiences only' },
      limit: { type: 'integer', description: '1-20' },
      temporalIntent: { type: 'string', enum: ['first', 'latest'] as const, description: 'events only' },
      eventType: { type: 'string', description: 'events only' },
      participants: { type: 'array', items: { type: 'string' }, description: 'events only' },
      scope: { type: 'string', enum: ['all', 'current', 'namespace', 'session'] as const, description: 'all/current; raw also supports namespace/session' },
      workspace: { type: 'string', description: '工作区名称或 namespace。' },
    },
    output: jsonOutput,
    execute: async ({ kind, query, scope, workspace, limit, offset, ...filters }, exec) => {
      const session = sessionOf(exec)
      if (kind === 'raw') {
        checkFields({ ...filters, offset }, [], 'memory_search(raw)', ['kind', 'query', 'scope', 'workspace', 'limit'])
        return runtime.searchRaw(session, query, limit, scope, workspace) as never
      }
      if (scope === 'session' || scope === 'namespace') throw new Error('Only raw supports scope=session or namespace.')
      if (kind === 'experiences') {
        checkFields(filters, [], 'memory_search(experiences)', ['kind', 'query', 'scope', 'workspace', 'limit', 'offset'])
        return runtime.searchExperiences(session, query, limit, offset, { scope, workspace }) as never
      }
      checkFields(filters, ['topic_id', 'temporalIntent', 'eventType', 'participants'], 'memory_search(events)', ['kind', 'query', 'scope', 'workspace', 'limit', 'offset', 'topic_id', 'temporalIntent', 'eventType', 'participants'])
      const { topic_id, ...eventFilters } = filters
      return runtime.searchEvents(session, query, {
        ...eventFilters, scope, workspace,
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(topic_id !== undefined ? { topicId: topic_id } : {}),
      }) as never
    },
  }))
  let searchDisposer: (() => void) | undefined
  let registeredSearchScope: DefaultSearchScope | undefined
  const syncSearch = () => {
    const scope: DefaultSearchScope = runtime.defaultSearchScope ?? 'all'
    if (searchDisposer && registeredSearchScope === scope) return
    searchDisposer?.()
    registeredSearchScope = scope
    searchDisposer = registerSearchTool(scope)
  }
  syncSearch()
  ctx.tools.register(defineTool({
    name: 'memory_read',
    description: 'This tool is provided by the StrataGate plugin. topics and topic navigate overviews; Markdown chapter topic_id searches only cited anchor events. blocks: list conversation Blocks (default session, oldest first). block: expand id to target. event: read Event id with excerpts and sourceHint.',
    parameters: {
      action: { type: 'string', enum: ['topics', 'topic', 'event', 'blocks', 'block'] as const, required: true },
      workspace: { type: 'string' },
      id: { type: 'string', description: 'topic/event/block only' },
      target: { oneOf: [{ type: 'string' }, { type: 'integer' }], description: 'block only; "L0" title, "L1" summary, "L2" key points, "L3" condensed, "L4" near-verbatim, "L5" full messages/tools, or "next".' },
      scope: { type: 'string', enum: ['session', 'namespace', 'all', 'current'] as const, description: 'topics (all/current) or blocks (session/namespace/all) only' },
      query: { type: 'string', description: 'topics only' },
      category: { type: 'string', enum: ['preferences', 'decisions', 'work', 'relationships', 'other'] as const, description: 'topics only' },
      offset: { type: 'integer', description: 'topics/blocks only' },
      limit: { type: 'integer', description: 'topics/blocks only' },
      order: { type: 'string', enum: ['oldest', 'latest'] as const, description: 'blocks only' },
    },
    output: jsonOutput,
    execute: async ({ action, workspace, ...args }, exec) => {
      const session = sessionOf(exec)
      if (action === 'topics') {
        checkFields(args, ['query', 'category', 'offset', 'limit', 'scope'], 'memory_read(topics)', ['action', 'query', 'category', 'offset', 'limit', 'scope', 'workspace'])
        if (args.scope === 'session' || args.scope === 'namespace') throw new Error('topics supports scope=all or current only.')
        const { query, category, offset, limit, scope } = args
        return runtime.listTopics(session, { ...(query !== undefined ? { query } : {}), ...(category !== undefined ? { category } : {}), ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}), ...(scope !== undefined ? { scope } : {}), ...(workspace !== undefined ? { workspace } : {}) }) as never
      }
      if (action === 'topic') {
        checkFields(args, ['id'], 'memory_read(topic)', ['action', 'id', 'workspace'])
        return runtime.expandTopic(session, requireField(args.id, 'id'), workspace) as never
      }
      if (action === 'blocks') {
        checkFields(args, ['scope', 'offset', 'limit', 'order'], 'memory_read(blocks)', ['action', 'scope', 'offset', 'limit', 'order', 'workspace'])
        if (args.scope === 'current') throw new Error('blocks supports scope=session, namespace or all only.')
        return runtime.blocks(session, args.scope, { ...args, ...(workspace !== undefined ? { workspace } : {}) }) as never
      }
      checkFields(args, action === 'block' ? ['id', 'target'] : ['id'], `memory_read(${action})`, action === 'block' ? ['action', 'id', 'target', 'workspace'] : ['action', 'id', 'workspace'])
      const id = requireField(args.id, 'id')
      return (action === 'block' ? runtime.expandBlock(session, id, args.target, workspace) : runtime.expandEvent(session, id, workspace)) as never
    },
  }))
  return syncSearch
}

function registerWritingTools(ctx: Context, runtime: StrataGateRuntime): () => void {
  let dailyDisposer: (() => void) | undefined
  let dailyScope: DailyNotesScope | undefined
  let eventDisposer: (() => void) | undefined
  let createEnabled: boolean | undefined
  const sync = () => {
    const scope: DailyNotesScope = runtime.dailyNotesScope ?? 'global'
    if (!runtime.dailyNotesEnabled) {
      dailyDisposer?.()
      dailyDisposer = undefined
      dailyScope = undefined
    } else if (!dailyDisposer || dailyScope !== scope) {
      dailyDisposer?.()
      dailyScope = scope
      dailyDisposer = registerDailyTool(ctx, runtime, scope)
    }
    if (eventDisposer && createEnabled === runtime.agentMemoryEnabled) return
    eventDisposer?.()
    createEnabled = runtime.agentMemoryEnabled
    eventDisposer = registerEventTool(ctx, runtime, createEnabled)
  }
  sync()
  runtime.onAgentMemoryAvailabilityChanged?.(sync)
  return sync
}

function registerDailyTool(ctx: Context, runtime: StrataGateRuntime, scope: DailyNotesScope = 'global') {
  return ctx.tools.register(defineTool({
    name: 'memory_daily',
    description: scope === 'namespace'
      ? 'This tool is provided by the StrataGate plugin. Workspace-scoped notes. read by date, search by query or list recent items. write needs title and content. To edit, supply unique exact old_text from a fresh read or tool result, empty replacement deletes. On conflict merge against returned text.'
      : 'This tool is provided by the StrataGate plugin. Shared notes. read by date, search by query or list recent items. write needs title and content. To edit, supply unique exact old_text from a fresh read or tool result, empty replacement deletes. On conflict merge against returned text. Include workspace in notes.',
    parameters: {
      action: { type: 'string', enum: ['read', 'write'] as const, required: true },
      date: { type: 'string', description: 'YYYY-MM-DD, defaults to today for writes.' },
      query: { type: 'string', description: 'read only' },
      offset: { type: 'number', description: 'read only' },
      title: { type: 'string', description: 'write only' },
      content: { type: 'string', description: 'write only' },
      old_text: { type: 'string', description: 'write edit only' },
    },
    output: jsonOutput,
    execute: async ({ action, ...args }, exec) => {
      if (!runtime.dailyNotesEnabled) throw new Error('Daily notes disabled.')
      const session = sessionOf(exec)
      await runtime.ensureSessionNamespace(session)
      const namespace = runtime.namespaceFor(session)
      if (action === 'read') {
        checkFields(args, ['date', 'query', 'offset'], 'memory_daily(read)', ['action', 'date', 'query', 'offset'])
        return runtime.dailyNotes.read(namespace, args) as never
      }
      if (action !== 'write') throw new Error('Expected read or write.')
      checkFields(args, ['date', 'title', 'content', 'old_text'], 'memory_daily(write)', ['action', 'date', 'title', 'content', 'old_text'])
      return runtime.writeSessionDailyNote(session, {
        ...args, title: requireField(args.title, 'title'), content: requireField(args.content, 'content'),
      }) as never
    },
  }))
}

function registerEventTool(ctx: Context, runtime: StrataGateRuntime, create: boolean) {
  return ctx.tools.register(defineTool({
    name: 'memory_write',
    description: `This tool is provided by the StrataGate plugin. ${create ? 'create: save a durable Event in content, including topic/project preferences or facts retrieved on demand. ' : ''}update changes title or summary, or supersedes Events; forget excludes an Event from recall. update and forget require id. profile updates one persistent Profile field automatically injected each model turn; value replaces the whole field, empty clears it. Fields: responsePreferences, standingInstructions (collaboration); userPreferredName, assistantPreferredName, userBackground, longTermGoals, persistentNotes (names and background); preferredLanguage (final answer) and reasoningLanguage (visible thinking, not hidden reasoning) are independent; defaultLocation (default), homeCity (residence) and currentCity (current, including travel, retained until changed or cleared) are independent, never infer or overwrite one from another; for unspecified local tasks prefer currentCity then defaultLocation. update, forget, profile and create with supersedesEventIds require explicit user consent and user_authorized=true. Single-turn details need no storage. Original messages are preserved.`,
    parameters: {
      action: { type: 'string', enum: create ? ['create', 'update', 'forget', 'profile'] as const : ['update', 'forget', 'profile'] as const, required: true },
      field: { type: 'string', enum: ['userPreferredName', 'assistantPreferredName', 'preferredLanguage', 'reasoningLanguage', 'defaultLocation', 'homeCity', 'currentCity', 'responsePreferences', 'standingInstructions', 'userBackground', 'longTermGoals', 'persistentNotes'] as const, description: 'profile only' },
      value: { type: 'string', description: 'profile only; empty clears' },
      id: { type: 'string', description: 'update/forget only' },
      workspace: { type: 'string', description: 'update/forget only; create writes to current workspace' },
      title: { type: 'string', description: 'create/update only' },
      content: { type: 'string', description: 'create only' },
      category: { type: 'string', enum: ['preference', 'decision', 'correction', 'fact'] as const, description: 'create only' },
      summary: { type: 'string', description: 'update only; create uses content' },
      supersedesEventIds: { type: 'array', items: { type: 'string' }, description: 'create/update only' },
      user_authorized: { type: 'boolean', description: 'required=true for update/forget/profile and replacing create' },
      reason: { type: 'string', description: 'create/forget only' },
    },
    output: jsonOutput,
    execute: async ({ action, user_authorized, ...args }, exec) => {
      const session = sessionOf(exec)
      if (action === 'profile') {
        checkFields(args, ['field', 'value'], 'memory_write(profile)', ['action', 'field', 'value', 'user_authorized'])
        if (user_authorized !== true) throw new Error('Profile update requires explicit user authorization (user_authorized=true).')
        return runtime.updatePersistentProfileFromTool(requireField(args.field, 'field'), requireField(args.value, 'value')) as never
      }
      if (action === 'create') {
        checkFields(args, ['title', 'content', 'category', 'supersedesEventIds', 'reason'], 'memory_write(create)', ['action', 'title', 'content', 'category', 'supersedesEventIds', 'reason', 'user_authorized'])
        const { content, category, ...options } = args
        return runtime.recordAgentMemory(session, requireField(content, 'content'), category, {
          ...options, ...(user_authorized !== undefined ? { userAuthorized: user_authorized } : {}),
        }) as never
      }
      if (action === 'forget') {
        checkFields(args, ['id', 'workspace', 'reason'], 'memory_write(forget)', ['action', 'id', 'workspace', 'reason', 'user_authorized'])
        const id = requireField(args.id, 'id')
        const userAuthorized = requireField(user_authorized, 'user_authorized')
        return runtime.forgetAgentMemory(session, id, userAuthorized, args.reason, args.workspace) as never
      }
      if (action !== 'update') throw new Error('Unknown event operation.')
      checkFields(args, ['id', 'workspace', 'title', 'summary', 'supersedesEventIds'], 'memory_write(update)', ['action', 'id', 'workspace', 'title', 'summary', 'supersedesEventIds', 'user_authorized'])
      const id = requireField(args.id, 'id')
      const userAuthorized = requireField(user_authorized, 'user_authorized')
      return runtime.updateAgentMemoryEvent(session, { ...args, id, userAuthorized }) as never
    },
  }))
}
