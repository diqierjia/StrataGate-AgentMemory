import { EXTERNAL_MEMORY_EXPORT_PROMPT_ZH_CN, type ExternalMemoryAction } from '@diqier/stratagate'
import type { DailyNotesScope, DefaultSearchScope } from '../config.js'
import { validDate } from '../daily-notes.js'
import type { FeedbackDraftInput, StrataGateRuntime } from '../runtime.js'
import {
  AdminHttpError,
  hasRequestBody,
  jsonBody,
  numeric,
  readJsonBody,
  sendJson,
  type WebRequest,
  type WebResponse,
} from './http.js'

const DUPLICATE_QUEUES = new Set(['all', 'review', 'ai', 'history'])
const DUPLICATE_ACTIONS = new Set(['rescan', 'merge', 'select', 'keep', 'undo', 'draft', 'takeover'])
const DISMISSIBLE_JOB_KINDS = new Set(['block-summary', 'event-extraction', 'graph-projection', 'topic-projection'])
const EXTERNAL_MEMORY_ACTIONS = new Set<ExternalMemoryAction>(['ADD', 'MERGE', 'SUPERSEDE', 'CONFLICT', 'IGNORE'])
const VECTOR_SETTING_PARAMS = [
  'embeddingUrl', 'embeddingKey', 'embeddingModel', 'vectorWeight', 'embeddingMinScore',
  'rerankUrl', 'rerankKey', 'rerankModel',
] as const

export function adminScopeSettings(runtime: StrataGateRuntime): {
  dailyNotesScope: DailyNotesScope
  defaultSearchScope: DefaultSearchScope
} {
  return {
    dailyNotesScope: runtime.dailyNotesScope ?? 'global',
    defaultSearchScope: runtime.defaultSearchScope ?? 'all',
  }
}

export async function handleSettings(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  if (req.method !== 'PATCH') throw new AdminHttpError(405, 'StrataGate settings require PATCH')
  sendJson(res, 200, await updateSettings(runtime, url, req))
}

async function updateSettings(runtime: StrataGateRuntime, url: URL, req: WebRequest): Promise<unknown> {
  const rawTurnSize = url.searchParams.get('blockTurnSize')?.trim()
  const rawLambda = url.searchParams.get('blockDecayLambda')?.trim()
  const rawEventLambda = url.searchParams.get('eventDecayLambda')?.trim()
  const rawAgentEnabled = url.searchParams.get('agentMemoryEnabled')?.trim()
  const rawAgentWeight = url.searchParams.get('agentMemoryRetrievalWeight')?.trim()
  const queryVectorParams = VECTOR_SETTING_PARAMS.filter((name) => url.searchParams.has(name))
  if (queryVectorParams.length > 0) {
    throw new AdminHttpError(400, 'Embedding settings must be sent in a JSON body; credentials in the URL are not accepted')
  }
  const body = hasRequestBody(req) ? await jsonBody(req, 'Embedding settings') : {}
  const suppliedVectorParams = VECTOR_SETTING_PARAMS.filter((name) => Object.hasOwn(body, name))
  const suppliedProfileLimit = Object.hasOwn(body, 'profileMaxLength')
  const suppliedBodyAgentEnabled = Object.hasOwn(body, 'agentMemoryEnabled')
  if (rawTurnSize === undefined && rawLambda === undefined && rawEventLambda === undefined && rawAgentEnabled === undefined && !suppliedBodyAgentEnabled && rawAgentWeight === undefined && suppliedVectorParams.length === 0 && !suppliedProfileLimit) {
    throw new AdminHttpError(400, 'blockTurnSize, blockDecayLambda, eventDecayLambda, agentMemoryEnabled, agentMemoryRetrievalWeight, profileMaxLength, or an embedding setting is required')
  }
  let turnSize: number | undefined
  let lambda: number | undefined
  let eventLambda: number | undefined
  let agentEnabled: boolean | undefined
  let agentWeight: number | undefined
  if (rawTurnSize !== undefined) {
    const value = Number(rawTurnSize)
    if (!rawTurnSize || !Number.isSafeInteger(value) || value < 1) {
      throw new AdminHttpError(400, 'blockTurnSize must be a positive integer')
    }
    turnSize = value
  }
  if (rawLambda !== undefined) {
    const value = Number(rawLambda)
    if (!rawLambda || !Number.isFinite(value) || value < 0) {
      throw new AdminHttpError(400, 'blockDecayLambda must be a non-negative finite number')
    }
    lambda = value
  }
  if (rawEventLambda !== undefined) {
    const value = Number(rawEventLambda)
    if (!rawEventLambda || !Number.isFinite(value) || value < 0) {
      throw new AdminHttpError(400, 'eventDecayLambda must be a non-negative finite number')
    }
    eventLambda = value
  }
  if (rawAgentEnabled !== undefined) {
    if (rawAgentEnabled === 'true' || rawAgentEnabled === '1') agentEnabled = true
    else if (rawAgentEnabled === 'false' || rawAgentEnabled === '0') agentEnabled = false
    else throw new AdminHttpError(400, 'agentMemoryEnabled must be a boolean')
  } else if (suppliedBodyAgentEnabled) {
    if (typeof body.agentMemoryEnabled !== 'boolean') {
      throw new AdminHttpError(400, 'agentMemoryEnabled must be a boolean')
    }
    agentEnabled = body.agentMemoryEnabled
  }
  if (rawAgentWeight !== undefined) {
    const value = Number(rawAgentWeight)
    if (rawAgentWeight === '' || !Number.isFinite(value) || value < 0 || value > 5) {
      throw new AdminHttpError(400, 'agentMemoryRetrievalWeight must be a finite number between 0 and 5')
    }
    agentWeight = value
  }
  const result: { blockTurnSize?: number; blockDecayLambda?: number; eventDecayLambda?: number; agentMemoryEnabled?: boolean; agentMemoryRetrievalWeight?: number; profileMaxLength?: number; vectorSettings?: Record<string, unknown> } = {}
  if (turnSize !== undefined) result.blockTurnSize = await runtime.adminSetBlockTurnSize(turnSize)
  if (lambda !== undefined) result.blockDecayLambda = await runtime.adminSetBlockDecayLambda(lambda)
  if (eventLambda !== undefined) result.eventDecayLambda = await runtime.adminSetEventDecayLambda(eventLambda)
  if (agentEnabled !== undefined) result.agentMemoryEnabled = runtime.adminSetAgentMemoryEnabled(agentEnabled)
  if (agentWeight !== undefined) result.agentMemoryRetrievalWeight = runtime.adminSetAgentMemoryRetrievalWeight(agentWeight)
  if (suppliedProfileLimit) {
    const value = body.profileMaxLength
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new AdminHttpError(400, 'profileMaxLength must be an integer')
    try {
      result.profileMaxLength = runtime.adminSetProfileTotalMaxLength(value)
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
      throw error
    }
  }
  if (suppliedVectorParams.length > 0) {
    const paramText = (name: string): string => {
      const value = body[name]
      if (typeof value !== 'string') throw new AdminHttpError(400, `${name} must be a string`)
      return value.trim()
    }
    const paramNumber = (name: string): number => {
      const value = body[name]
      if (typeof value !== 'number' && typeof value !== 'string') throw new AdminHttpError(400, `${name} must be a number`)
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) throw new AdminHttpError(400, `${name} must be a finite number`)
      return parsed
    }
    try {
      result.vectorSettings = runtime.adminSetVectorSettings({
        ...(suppliedVectorParams.includes('embeddingUrl') ? { embeddingUrl: paramText('embeddingUrl') } : {}),
        ...(suppliedVectorParams.includes('embeddingKey') ? { embeddingKey: paramText('embeddingKey') } : {}),
        ...(suppliedVectorParams.includes('embeddingModel') ? { embeddingModel: paramText('embeddingModel') } : {}),
        ...(suppliedVectorParams.includes('vectorWeight') ? { vectorWeight: paramNumber('vectorWeight') } : {}),
        ...(suppliedVectorParams.includes('embeddingMinScore') ? { embeddingMinScore: paramNumber('embeddingMinScore') } : {}),
        ...(suppliedVectorParams.includes('rerankUrl') ? { rerankUrl: paramText('rerankUrl') } : {}),
        ...(suppliedVectorParams.includes('rerankKey') ? { rerankKey: paramText('rerankKey') } : {}),
        ...(suppliedVectorParams.includes('rerankModel') ? { rerankModel: paramText('rerankModel') } : {}),
      })
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
      throw error
    }
  }
  return result
}

export async function handleProfile(runtime: StrataGateRuntime, req: WebRequest, res: WebResponse): Promise<void> {
  // This is the authenticated Settings editor. Redacting its editable values
  // would replace user data with placeholders on the next save.
  sendJson(res, 200, await persistentProfile(runtime, req), true)
}

async function persistentProfile(runtime: StrataGateRuntime, req: WebRequest): Promise<unknown> {
  if (req.method === 'GET') {
    const snapshot = runtime.getProfileSnapshot()
    return { ...snapshot.profile, _revisions: snapshot.revisions, _limits: { totalMaxLength: runtime.getProfileTotalMaxLength?.() ?? undefined } }
  }
  if (req.method !== 'PATCH') throw new AdminHttpError(405, 'Persistent Profile requires GET or PATCH')
  const input = await readJsonBody(req, {
    limit: 16 * 1024,
    tooLargeMessage: 'Profile update exceeds 16 KB',
    invalidJsonMessage: 'Profile update must be valid JSON',
    invalidObjectMessage: 'Profile update must be an object',
  })
  if (Object.keys(input).length !== 4 || !Object.hasOwn(input, 'field') || !Object.hasOwn(input, 'value') || !Object.hasOwn(input, 'expectedValue') || !Object.hasOwn(input, 'expectedRevision')
    || typeof input.field !== 'string' || typeof input.value !== 'string' || typeof input.expectedValue !== 'string'
    || !Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0) {
    throw new AdminHttpError(400, 'Profile update requires field, value, expectedValue strings and expectedRevision number')
  }
  try {
    const result = runtime.updatePersistentProfile(input.field, input.value, 'settings', null, input.expectedValue, input.expectedRevision as number)
    if (result.conflict) throw new AdminHttpError(409, '该项刚刚在其他位置更新')
    const snapshot = runtime.getProfileSnapshot()
    return { ...result, snapshot: { ...snapshot.profile, _revisions: snapshot.revisions, _limits: { totalMaxLength: runtime.getProfileTotalMaxLength?.() ?? undefined } } }
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
    throw error
  }
}

export async function handleFeedback(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  if (req.method === 'GET') {
    const namespace = url.searchParams.get('namespace')?.trim() ?? ''
    if (!namespace) throw new AdminHttpError(400, 'namespace is required')
    const result = runtime.adminFeedbackDraft(namespace)
    sendJson(res, 200, { ...result, diagnostics: result.draft?.diagnostics ?? await runtime.diagnosticReport?.(namespace) })
    return
  }
  if (req.method !== 'PUT') throw new AdminHttpError(405, 'StrataGate feedback requires GET or PUT')
  const body = await readJsonBody(req, {
    limit: 128 * 1024,
    tooLargeMessage: 'feedback draft cannot exceed 128 KB',
    invalidJsonMessage: 'feedback draft must be valid JSON',
    invalidObjectMessage: 'feedback request requires a JSON body',
  })
  const namespace = typeof body.namespace === 'string' ? body.namespace.trim() : ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const draft: FeedbackDraftInput = {}
  if (typeof body.title === 'string') draft.title = body.title
  if (typeof body.description === 'string') draft.description = body.description
  if (Array.isArray(body.reproduction)) draft.reproduction = body.reproduction.filter((value): value is string => typeof value === 'string')
  if (typeof body.expected === 'string') draft.expected = body.expected
  if (typeof body.actual === 'string') draft.actual = body.actual
  if (typeof body.errorContext === 'string') draft.errorContext = body.errorContext
  if (typeof body.bodyMarkdown === 'string') draft.bodyMarkdown = body.bodyMarkdown
  sendJson(res, 200, runtime.adminSaveFeedbackDraft(namespace, draft))
}

export async function handleDuplicates(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (!(runtime.hasAdminNamespace ? await runtime.hasAdminNamespace(namespace) : await runtime.adminReadModel(namespace))) throw new AdminHttpError(404, `Unknown StrataGate namespace: ${namespace}`)
  if (req.method === 'GET') {
    const queue = url.searchParams.get('queue') ?? 'all'
    if (!DUPLICATE_QUEUES.has(queue)) throw new AdminHttpError(400, 'Invalid duplicate queue')
    sendJson(res, 200, await runtime.adminDuplicateRepairPairs(
      namespace,
      numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER),
      numeric(url.searchParams.get('limit'), 20, 1, 50),
      queue,
      url.searchParams.has('focusLeft') && url.searchParams.has('focusRight')
        ? { leftId: url.searchParams.get('focusLeft')!, rightId: url.searchParams.get('focusRight')! }
        : undefined,
    ))
    return
  }
  if (req.method !== 'POST') throw new AdminHttpError(405, 'Duplicate review requires GET or POST')
  const input = await readJsonBody(req, {
    limit: 65536,
    tooLargeMessage: 'Duplicate control exceeds 64 KB',
    invalidJsonMessage: 'Invalid JSON',
    invalidObjectMessage: 'Invalid duplicate control',
  })
  if (!DUPLICATE_ACTIONS.has(String(input.action))) throw new AdminHttpError(400, 'Invalid duplicate action')
  const pair = input.pair as { leftId: string; rightId: string; leftFingerprint: string; rightFingerprint: string; exact: boolean; similarity: number } | undefined
  if (input.action !== 'rescan' && (!pair || ![pair.leftId, pair.rightId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)
    || ![pair.leftFingerprint, pair.rightFingerprint].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) {
    throw new AdminHttpError(400, 'Invalid duplicate pair')
  }
  if ((input.action === 'merge' || input.action === 'select') && (!pair || input.keepId !== pair.leftId && input.keepId !== pair.rightId)) {
    throw new AdminHttpError(400, 'Invalid keeper')
  }
  if (input.action === 'undo' && (typeof input.undoId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.undoId))) {
    throw new AdminHttpError(400, 'Invalid undo record')
  }
  const draft = input.draft as { title?: unknown; summary?: unknown } | undefined
  if (input.action === 'merge' && (!draft || typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 200
    || typeof draft.summary !== 'string' || !draft.summary.trim() || draft.summary.length > 12000)) {
    throw new AdminHttpError(400, '请提供完整的合并标题和正文')
  }
  try {
    if (input.regenerate !== undefined && typeof input.regenerate !== 'boolean') throw new AdminHttpError(400, 'Invalid regeneration option')
    const result = await runtime.adminDuplicateRepairControl(
      namespace,
      input.action as 'rescan' | 'merge' | 'select' | 'keep' | 'undo' | 'draft' | 'takeover',
      pair,
      input.keepId as string | undefined,
      input.undoId as string | undefined,
      draft as { title: string; summary: string } | undefined,
      input.regenerate === true,
    )
    if (!result.ok) throw new AdminHttpError(409, '卡片已变化、置顶或存在时间/冲突关系，未执行合并；请刷新查看')
    sendJson(res, 200, result)
  } catch (error) {
    if (error instanceof AdminHttpError) throw error
    throw new AdminHttpError(409, error instanceof Error ? error.message : String(error))
  }
}

export async function handleDiagnostics(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (req.method === 'POST') {
    const category = url.searchParams.get('category') ?? ''
    if (!['timeout', 'network', 'request-failed'].includes(category)) throw new AdminHttpError(400, 'Unknown frontend diagnostic category')
    runtime.diagnostics.record({ namespace, stage: 'frontend' }, { errors: 1 }, { error: category })
    sendJson(res, 200, { recorded: true })
    return
  }
  if (req.method !== 'GET') throw new AdminHttpError(405, 'StrataGate diagnostics require GET or POST')
  const id = url.searchParams.get('id') ?? undefined
  sendJson(res, 200, await runtime.diagnosticReport(namespace, { ...(id ? { id, details: true } : {}), offset: numeric(url.searchParams.get('offset'), 0, 0, 2000) }))
}

export async function handleGraphControl(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  if (req.method !== 'POST') throw new AdminHttpError(405, 'Graph control requires POST')
  sendJson(res, 200, await runtime.adminGraphControl(url.searchParams.get('action') ?? '', url.searchParams.get('token') ?? undefined))
}

export async function handleModels(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  // Keep the existing memory-processing model picker separate from the
  // endpoint-based embedding/rerank model lists.
  if (req.method === 'GET' && !url.searchParams.has('kind')) {
    if (url.searchParams.has('url') || url.searchParams.has('key')) {
      throw new AdminHttpError(400, 'Model credentials must be sent in a JSON body; credentials in the URL are not accepted')
    }
    sendJson(res, 200, await runtime.adminMemoryModelCatalog(url.searchParams.get('provider') || undefined))
    return
  }
  if (req.method === 'POST' && !hasRequestBody(req)) {
    throw new AdminHttpError(405, 'Memory models require GET; embedding/rerank listing requires a JSON body')
  }
  if (req.method !== 'GET' && req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate model listing requires GET or POST')
  if (req.method === 'GET' && (url.searchParams.has('url') || url.searchParams.has('key'))) {
    throw new AdminHttpError(400, 'Model credentials must be sent in a JSON body; credentials in the URL are not accepted')
  }
  const body = req.method === 'POST' ? await jsonBody(req, 'Model listing') : {}
  const kindValue = req.method === 'POST' ? body.kind : url.searchParams.get('kind')
  const kind = typeof kindValue === 'string' && kindValue ? kindValue : 'embedding'
  if (kind !== 'embedding' && kind !== 'rerank') throw new AdminHttpError(400, 'Unsupported model list kind')
  if (req.method === 'POST' && (body.url !== undefined && typeof body.url !== 'string'
    || body.key !== undefined && typeof body.key !== 'string')) {
    throw new AdminHttpError(400, 'Model url and key must be strings')
  }
  // Optional body overrides let the settings form test credentials before saving.
  const override = {
    ...(typeof body.url === 'string' ? { url: body.url } : {}),
    ...(typeof body.key === 'string' ? { key: body.key } : {}),
  }
  const models = kind === 'rerank'
    ? await runtime.adminListRerankModels(override)
    : await runtime.adminListEmbeddingModels(override)
  sendJson(res, 200, { kind, models })
}

export async function handleDailyNotes(runtime: StrataGateRuntime, path: string, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  // Snapshot the active DailyNotes instance once so a live scope switch mid-request
  // cannot diverge between namespace validation, disk write and response scope.
  const notes = runtime.dailyNotes
  const scope = notes?.scope ?? runtime.dailyNotesScope ?? 'global'
  const requireScopedNamespace = () => {
    if (scope === 'namespace' && !namespace) throw new AdminHttpError(400, 'namespace is required')
  }

  if (path.endsWith('/open-directory')) {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'Daily directory open requires POST')
    requireScopedNamespace()
    sendJson(res, 200, await runtime.adminOpenDailyDirectory(namespace, AbortSignal.timeout(15_000)))
    return
  }
  if (req.method === 'POST' || req.method === 'PATCH') {
    requireScopedNamespace()
    if (!notes) throw new AdminHttpError(500, 'Daily notes unavailable')
    const body = await jsonBody(req, 'Daily note', 1024 * 1024)
    if (typeof body.title !== 'string' || typeof body.content !== 'string'
      || (body.date !== undefined && typeof body.date !== 'string')
      || (body.old_text !== undefined && typeof body.old_text !== 'string')) {
      throw new AdminHttpError(400, 'date、title、content 或 old_text 格式无效')
    }
    try {
      const result = await notes.write(namespace, {
        title: body.title,
        content: body.content,
        ...(typeof body.date === 'string' ? { date: body.date } : {}),
        ...(typeof body.old_text === 'string' ? { old_text: body.old_text } : {}),
      })
      sendJson(res, 200, { scope: notes.scope, ...result })
    } catch (error) {
      if (error instanceof TypeError) throw new AdminHttpError(400, error.message)
      throw new AdminHttpError(409, error instanceof Error ? error.message : String(error))
    }
    return
  }
  if (req.method !== 'GET') throw new AdminHttpError(405, 'Daily notes require GET, POST or PATCH')
  requireScopedNamespace()
  if (path.endsWith('/note')) {
    const date = url.searchParams.get('date') ?? ''
    try { validDate(date) } catch { throw new AdminHttpError(400, 'date 必须是有效的 YYYY-MM-DD') }
    try {
      sendJson(res, 200, await runtime.adminDailyNote(namespace, date), true)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AdminHttpError(404, '该日期的笔记文件不存在')
      throw error
    }
    return
  }
  sendJson(res, 200, await runtime.adminDailyNotes(namespace))
}

export async function handleStorageOpenDirectory(runtime: StrataGateRuntime, req: WebRequest, res: WebResponse): Promise<void> {
  if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate data directory open requires POST')
  sendJson(res, 200, await runtime.adminOpenDataDirectory(AbortSignal.timeout(15_000)))
}

export async function handleJobDismiss(runtime: StrataGateRuntime, req: WebRequest, res: WebResponse): Promise<void> {
  if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate job dismissal requires POST')
  const input = await readJsonBody(req, {
    limit: 65536,
    tooLargeMessage: 'Job dismissal exceeds 64 KB',
    invalidJsonMessage: 'Invalid JSON',
    invalidObjectMessage: 'Invalid job dismissal',
    fallbackToEmptyObject: true,
  })
  const namespace = typeof input.namespace === 'string' ? input.namespace.trim() : ''
  if (!namespace || (input.dismissAll !== true
    && (typeof input.kind !== 'string' || !DISMISSIBLE_JOB_KINDS.has(input.kind) || typeof input.id !== 'string' || !input.id.trim()))) {
    throw new AdminHttpError(400, 'Invalid job dismissal')
  }
  if (!(runtime.hasAdminNamespace ? await runtime.hasAdminNamespace(namespace) : await runtime.adminReadModel(namespace))) throw new AdminHttpError(404, `Unknown StrataGate namespace: ${namespace}`)
  sendJson(res, 200, await runtime.adminDismissFailedJob(namespace, input.dismissAll === true ? { dismissAll: true } : {
    kind: input.kind as 'block-summary' | 'event-extraction' | 'graph-projection' | 'topic-projection',
    id: input.id as string,
  }))
}

export async function handleLettersNote(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  if (req.method !== 'GET') throw new AdminHttpError(405, 'Letters require GET')
  const namespace = url.searchParams.get('namespace')?.trim()
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const date = url.searchParams.get('date') ?? ''
  try { validDate(date) } catch { throw new AdminHttpError(400, 'date 必须是有效的 YYYY-MM-DD') }
  const letter = await runtime.adminDailyLetterView(namespace, date)
  if (!letter) throw new AdminHttpError(404, '该日期没有来信')
  sendJson(res, 200, letter, true)
}

export async function handleDreaming(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (req.method === 'GET') {
    sendJson(res, 200, await runtime.adminDreamingStatus(namespace))
    return
  }
  if (req.method !== 'POST') throw new AdminHttpError(405, 'Dreaming requires GET or POST')
  const action = url.searchParams.get('action') ?? ''
  const id = url.searchParams.get('id') || undefined
  if (action === 'open-session') {
    if (!id) throw new AdminHttpError(400, 'id is required')
    sendJson(res, 200, await runtime.adminDreamingSession(namespace, id))
    return
  }
  if (action === 'settings') {
    const body = await jsonBody(req, 'Dreaming settings')
    sendJson(res, 200, await runtime.adminUpdateDreamingSettings(namespace, body as {
      autoEnabled?: boolean
      dailyTokenBudget?: number
      dailyLettersEnabled?: boolean
      workspaceAutoEnabled?: boolean
    }))
    return
  }
  if (action === 'revert') {
    const body = await jsonBody(req, 'Dreaming revert') as { runId?: unknown; changeId?: unknown }
    const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : (id ?? '')
    const changeId = typeof body.changeId === 'string' && body.changeId.trim()
      ? body.changeId.trim()
      : (url.searchParams.get('changeId')?.trim() || undefined)
    if (!runId) throw new AdminHttpError(400, 'runId is required')
    sendJson(res, 200, await runtime.adminDreamingRevert(namespace, runId, changeId))
    return
  }
  if (!['start', 'pause', 'resume', 'terminate'].includes(action) || (action !== 'start' && !id)) {
    throw new AdminHttpError(400, 'Invalid Dreaming control')
  }
  sendJson(res, 200, await runtime.adminDreamingControl(namespace, action, id))
}

export async function handleImport(runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse): Promise<void> {
  if (req.method === 'GET') {
    if (url.searchParams.get('operation') === 'status') {
      const namespace = url.searchParams.get('namespace')?.trim() ?? ''
      if (!namespace) throw new AdminHttpError(400, 'namespace is required')
      const jobId = url.searchParams.get('jobId')?.trim() || undefined
      sendJson(res, 200, await runtime.adminExternalMemoryStatus(namespace, jobId))
    } else {
      sendJson(res, 200, { prompt: EXTERNAL_MEMORY_EXPORT_PROMPT_ZH_CN, schemaVersion: 'stratagate.external-memory.v2' })
    }
    return
  }
  if (req.method !== 'POST') throw new AdminHttpError(405, 'External memory import requires GET or POST')
  sendJson(res, 200, await importExternalMemory(runtime, req))
}

async function importExternalMemory(runtime: StrataGateRuntime, req: WebRequest): Promise<unknown> {
  const body = await readJsonBody(req, {
    limit: 4 * 1024 * 1024,
    tooLargeMessage: '导入数据不能超过 4 MB',
    invalidJsonMessage: '导入数据必须是合法 JSON',
    invalidObjectMessage: '导入请求缺少 JSON body',
  })
  const namespace = typeof body.namespace === 'string' ? body.namespace.trim() : ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const operation = typeof body.operation === 'string' ? body.operation : 'preview'
  if (operation === 'preview') {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) throw new AdminHttpError(400, 'text is required')
    return runtime.adminPreviewExternalMemory(namespace, text)
  }
  if (operation === 'status') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : undefined
    return runtime.adminExternalMemoryStatus(namespace, jobId)
  }
  if (operation === 'retry') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    return runtime.adminRetryExternalMemory(namespace, jobId)
  }
  if (operation === 'abandon') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    return runtime.adminAbandonExternalMemory(namespace, jobId)
  }
  if (operation === 'commit') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    const choices = Array.isArray(body.choices) ? body.choices.flatMap((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return []
      const item = value as Record<string, unknown>
      const index = item.index
      const action = typeof item.action === 'string' ? item.action.toUpperCase() as ExternalMemoryAction : 'IGNORE'
      return Number.isSafeInteger(index) && EXTERNAL_MEMORY_ACTIONS.has(action) ? [{ index: index as number, action }] : []
    }) : []
    return runtime.adminCommitExternalMemory(namespace, jobId, choices)
  }
  if (operation === 'undo') {
    const sourceBlockId = typeof body.sourceBlockId === 'string' ? body.sourceBlockId.trim() : ''
    if (!sourceBlockId) throw new AdminHttpError(400, 'sourceBlockId is required')
    return runtime.adminUndoExternalMemory(namespace, sourceBlockId)
  }
  throw new AdminHttpError(400, 'operation must be preview, status, retry, abandon, commit, or undo')
}

export async function handleAgentMemories(runtime: StrataGateRuntime, url: URL, res: WebResponse): Promise<void> {
  const sessionId = url.searchParams.get('session')?.trim() ?? ''
  sendJson(res, 200, await runtime.adminAgentMemories({
    ...(sessionId ? { sessionId } : {}),
    ...(url.searchParams.get('includeArchived') === 'true' ? { includeArchived: true } : {}),
  }))
}
