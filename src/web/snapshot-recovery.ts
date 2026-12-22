import {
  deterministicBlockLayers,
  estimateTokens,
  formatRawTranscript,
  hasBlockSummaryLayers,
  preserveAttachmentReferences,
  type AdminReadModel,
  type MemoryBlock,
  type RawMessage,
} from '@diqier/stratagate'
import { derivationJobState } from './derivation-status.js'

export const LEGACY_THREAD_ID = '__legacy__'

export interface DisplayBlock {
  id: string
  source: MemoryBlock
  threadId: string
  messages: RawMessage[]
  virtual: boolean
  turnRange: [number, number]
}

export interface RecoveredSnapshotView {
  blocks: DisplayBlock[]
  openMessages: Array<{ message: RawMessage; threadId: string }>
  receiptThreads: Map<string, string>
  receiptActivity: Map<string, string>
  receiptTurns: Map<string, number>
}

export interface DisplayLayer {
  level: number
  content: string
  tokens: number
  percentOfL5: number
}

export function associationIndex<T>(values: readonly T[], keys: (value: T) => readonly string[]): Map<string, T[]> {
  const index = new Map<string, T[]>()
  for (const value of values) for (const key of new Set(keys(value))) {
    const group = index.get(key) ?? []
    group.push(value)
    index.set(key, group)
  }
  return index
}

export function indexedAssociations<T>(index: ReadonlyMap<string, readonly T[]>, keys: Iterable<string>, order: ReadonlyMap<T, number>): T[] {
  const values = new Set<T>()
  for (const key of keys) for (const value of index.get(key) ?? []) values.add(value)
  return [...values].sort((left, right) => order.get(left)! - order.get(right)!)
}

export function withLayerMetrics(layers: Array<{ level: number; content: string }>): DisplayLayer[] {
  const tokenCounts = new Map(layers.map(({ level, content }) => [level, estimateTokens(content)]))
  const l5Tokens = tokenCounts.get(5) ?? 0
  return layers.map((layer) => {
    const tokens = tokenCounts.get(layer.level) ?? 0
    const percentOfL5 = layer.level === 5
      ? 100
      : l5Tokens > 0 ? Math.round(tokens / l5Tokens * 100) : 0
    return { ...layer, tokens, percentOfL5 }
  })
}

export function blockLayers(block: MemoryBlock): DisplayLayer[] {
  const deterministic = deterministicBlockLayers(block.l5Raw)
  if (!hasBlockSummaryLayers(block)) {
    return withLayerMetrics([
      { level: 3, content: preserveAttachmentReferences(deterministic.l3Condensed, block.l5Raw) },
      { level: 4, content: preserveAttachmentReferences(deterministic.l4Readable, block.l5Raw) },
      { level: 5, content: preserveAttachmentReferences(formatRawTranscript(block.l5Raw), block.l5Raw) },
    ])
  }
  return withLayerMetrics([
    { level: 0, content: preserveAttachmentReferences(`${block.l0Title}\nTags: ${block.l0Tags.join(', ') || 'none'}`, block.l5Raw) },
    { level: 1, content: preserveAttachmentReferences(block.l1Summary || block.l0Title, block.l5Raw) },
    { level: 2, content: preserveAttachmentReferences(block.l2Keypoints.map((point) => `- ${point}`).join('\n') || block.l1Summary || block.l0Title, block.l5Raw) },
    { level: 3, content: preserveAttachmentReferences(deterministic.l3Condensed || block.l2Keypoints.join('\n') || block.l1Summary, block.l5Raw) },
    { level: 4, content: preserveAttachmentReferences(deterministic.l4Readable || deterministic.l3Condensed, block.l5Raw) },
    { level: 5, content: preserveAttachmentReferences(formatRawTranscript(block.l5Raw), block.l5Raw) },
  ])
}

export function virtualBlockLayers(block: DisplayBlock): DisplayLayer[] {
  if (!block.virtual || block.messages.length === block.source.l5Raw.length) return blockLayers(block.source)
  const deterministic = deterministicBlockLayers(block.messages)
  const natural = block.messages.filter(({ role }) => role === 'user' || role === 'assistant')
  const firstUser = natural.find(({ role, content }) => role === 'user' && content.trim())
  const title = firstUser?.content.replace(/\s+/g, ' ').trim().slice(0, 80) || '旧会话片段'
  const summary = natural.map(({ content }) => content.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 500)
  const keypoints = natural.filter(({ role }) => role === 'user').map(({ content }) => content.replace(/\s+/g, ' ').trim().slice(0, 160))
  return withLayerMetrics([
    { level: 0, content: title },
    { level: 1, content: summary || title },
    { level: 2, content: keypoints.map((point) => `• ${point}`).join('\n') || summary || title },
    { level: 3, content: deterministic.l3Condensed },
    { level: 4, content: deterministic.l4Readable },
    { level: 5, content: formatRawTranscript(block.messages) },
  ])
}

export function receiptThreadId(id: string): string | null {
  const match = /^dsh:(.+):turn:\d+$/.exec(id)
  return match?.[1]?.trim() || null
}

export function receiptTurnNumber(id: string): number | null {
  const match = /^dsh:(.+):turn:(\d+)$/.exec(id)
  if (!match) return null
  const turn = Number(match[2])
  return Number.isSafeInteger(turn) ? turn : null
}

export function timestampKey(value: string): string {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? String(parsed) : value
}

export function receiptTurnKey(threadId: string, createdAt: string): string {
  return `${threadId}\u0000${timestampKey(createdAt)}`
}

export function recoverSnapshotView(snapshot: AdminReadModel): RecoveredSnapshotView {
  const failedSummaries = new Set(snapshot.summaryJobs.filter(job => derivationJobState(job, job.status === 'succeeded') === 'terminal-failed').map(job => job.blockId))
  const receiptThreads = new Map<string, string>()
  const receiptActivity = new Map<string, string>()
  const receiptTurns = new Map<string, number>()
  const receiptCandidates = new Map<string, Set<string>>()
  for (const receipt of snapshot.ingestionReceipts) {
    const threadId = receiptThreadId(receipt.id)
    if (!threadId) continue
    receiptThreads.set(receipt.id, threadId)
    const turn = receiptTurnNumber(receipt.id)
    if (turn !== null) receiptTurns.set(receiptTurnKey(threadId, receipt.createdAt), turn)
    const currentActivity = receiptActivity.get(threadId)
    if (!currentActivity || receipt.createdAt > currentActivity) receiptActivity.set(threadId, receipt.createdAt)
    const key = timestampKey(receipt.createdAt)
    const candidates = receiptCandidates.get(key) ?? new Set<string>()
    candidates.add(threadId)
    receiptCandidates.set(key, candidates)
  }
  const exactThreadAt = new Map([...receiptCandidates]
    .filter(([, ids]) => ids.size === 1)
    .map(([createdAt, ids]) => [createdAt, [...ids][0]!] as const))

  const recoverMessages = (messages: readonly RawMessage[]): Array<{ message: RawMessage; threadId: string }> => {
    let precedingThreadId: string | null = null
    return messages.map((message) => {
      const explicit = message.threadId?.trim()
      const exact = exactThreadAt.get(timestampKey(message.createdAt))
      const recovered = explicit || exact || (message.role === 'assistant' ? precedingThreadId : null)
      const threadId = recovered || LEGACY_THREAD_ID
      if (message.role === 'user' || explicit || exact) precedingThreadId = threadId
      return { message, threadId }
    })
  }

  const blocks: DisplayBlock[] = []
  for (const source of snapshot.blocks) {
    const recovered = recoverMessages(source.l5Raw)
    const groups = new Map<string, RawMessage[]>()
    for (const item of recovered) {
      const messages = groups.get(item.threadId) ?? []
      messages.push(item.message)
      groups.set(item.threadId, messages)
    }
    // A terminal summary still needs its own Block notice when no raw source
    // can be read. Use only the recorded thread, or the existing legacy scope.
    if (groups.size === 0 && failedSummaries.has(source.id)) {
      groups.set(source.threadId?.trim() || LEGACY_THREAD_ID, [])
    }
    const entries = [...groups]
    for (const [threadId, messages] of entries) {
      const virtual = !source.threadId && (entries.length > 1 || threadId !== LEGACY_THREAD_ID)
      blocks.push({
        id: entries.length > 1 ? `virtual:${source.id}:${encodeURIComponent(threadId)}` : source.id,
        source,
        threadId,
        messages,
        virtual,
        turnRange: [0, 0],
      })
    }
  }

  const turnCounters = new Map<string, number>()
  for (const block of blocks) {
    if (block.source.threadId) {
      const turnMessages = block.messages.filter(({ role }) => role === 'user')
      const dshTurns = turnMessages
        .map((message) => receiptTurns.get(receiptTurnKey(block.threadId, message.createdAt)))
      block.turnRange = dshTurns.length > 0 && dshTurns.every((turn): turn is number => turn !== undefined)
        ? [dshTurns.reduce((a, b) => Math.min(a, b), Infinity), dshTurns.reduce((a, b) => Math.max(a, b), -Infinity)]
        : [block.source.startTurn, block.source.endTurn]
      turnCounters.set(block.threadId, Math.max(turnCounters.get(block.threadId) ?? 0, block.turnRange[1]))
      continue
    }
    const turns = Math.max(1, block.messages.filter(({ role }) => role === 'user').length)
    const start = (turnCounters.get(block.threadId) ?? 0) + 1
    block.turnRange = [start, start + turns - 1]
    turnCounters.set(block.threadId, start + turns - 1)
  }

  return {
    blocks,
    openMessages: recoverMessages(snapshot.openTail),
    receiptThreads,
    receiptActivity,
    receiptTurns,
  }
}

export function conversationRows(
  snapshot: AdminReadModel,
  view = recoverSnapshotView(snapshot),
): Array<{ id: string; label: string; blocks: number; lastActivityAt: string | null }> {
  const skippedSummaryIds = new Set(snapshot.summaryJobs.filter((job) => job.status === 'skipped').map((job) => job.blockId))
  const blocksByThread = associationIndex(view.blocks, block => [block.threadId])
  const openByThread = associationIndex(view.openMessages, message => [message.threadId])
  const ids = new Set([
    ...view.blocks.map((block) => block.threadId),
    ...view.openMessages.map(({ threadId }) => threadId),
    ...view.receiptThreads.values(),
  ])
  return [...ids].map((id) => {
    const blocks = blocksByThread.get(id) ?? []
    const visibleBlocks = blocks.filter((block) => !skippedSummaryIds.has(block.source.id))
    const messages = [
      ...blocks.flatMap((block) => block.messages),
      ...(openByThread.get(id) ?? []).map(({ message }) => message),
    ]
    const firstUser = messages.find(({ role, content }) => role === 'user' && content.trim())
    const title = firstUser?.content.replace(/\s+/g, ' ').trim().slice(0, 28)
    const timestamps = [
      ...blocks.map(({ source }) => source.createdAt),
      ...messages.map(({ createdAt }) => createdAt),
      ...(view.receiptActivity.get(id) ? [view.receiptActivity.get(id)!] : []),
    ].sort()
    return {
      id,
      label: id === LEGACY_THREAD_ID ? '历史对话' : title || `对话 ${id.slice(0, 8)}`,
      blocks: visibleBlocks.length,
      lastActivityAt: timestamps.at(-1) ?? null,
    }
  }).sort((left, right) => String(right.lastActivityAt).localeCompare(String(left.lastActivityAt)))
}
