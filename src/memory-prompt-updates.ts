import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { emptyProfile, PROFILE_FIELDS, renderPersistentProfile, type PersistentProfile, type ProfileField } from '@diqier/stratagate'
import { dshMessageSource, dshReplaceSurfaceOp, isStrataGateMessageSource } from './dsh-compatibility.js'

const updateHeader = '[StrataGate 记忆更新]\n'
const retired = '[StrataGate 旧记忆更新已失效]'

export function isMemoryUpdate(event: SessionEvent | undefined, includeRetired = true): boolean {
  if (event?.type !== 'user/message' || !isStrataGateMessageSource(event.data.source)) return false
  if ((event.data.source as { form?: string }).form !== 'recall') return false
  const [part] = event.data.content
  return event.data.content.length === 1 && part?.type === 'text'
    && (part.text.startsWith(updateHeader) || includeRetired && part.text === retired)
}

export function memoryUpdateOrigin(session: Session, event: SessionEvent): SessionSeq {
  if (event.type !== 'user/message' || event.surfaceOp === 'append' || !isMemoryUpdate(event)) return event.seq
  const original = event.sourceEventSeqs?.[0]
  return original !== undefined && isMemoryUpdate(session.eventAt(original), false) ? original : event.seq
}

type Snapshot = {
  scope: string
  profile: PersistentProfile
  profileText: string
  directory: string
  daily: string
}

type State = {
  base: Snapshot
  latest: Snapshot
  generation: number
  committed: SessionSeq[]
  pending?: { id: string; start: number; next: Snapshot }
}

function directoryChanges(previous: string, current: string): string[] | undefined {
  if (previous === current) return []
  if (!current) return undefined
  if (!previous) return [current]
  const [oldHeader, ...oldEntries] = previous.split(/\n(?=- )/u)
  const [header, ...entries] = current.split(/\n(?=- )/u)
  if (header !== oldHeader || entries.length < oldEntries.length) return undefined
  const topicId = (entry: string) => /^- ([^：\n]+)：/u.exec(entry)?.[1]
  const previousById = new Map(oldEntries.map(entry => [topicId(entry), entry]))
  const ids = entries.map(topicId)
  const currentIds = new Set(ids)
  if (previousById.has(undefined) || previousById.size !== oldEntries.length || currentIds.has(undefined)
    || currentIds.size !== entries.length || oldEntries.some(entry => !currentIds.has(topicId(entry)))) return undefined
  const changes: string[] = []
  for (const [position, entry] of entries.entries()) {
    const id = ids[position]
    const prior = previousById.get(id)
    if (entry === prior) continue
    if (!prior) {
      changes.push(`第 ${position + 1} 项新增主题\n${entry}`)
      continue
    }
    if (entry.split('\n').length < prior.split('\n').length) return undefined
    if (entry.startsWith(`${prior}\n  - `)) {
      changes.push(`${id} 末尾新增小节${entry.slice(prior.length)}`)
    } else {
      changes.push(`替换主题 ${id}\n${entry}`)
    }
  }
  if (ids.filter(id => previousById.has(id)).some((id, index) => id !== topicId(oldEntries[index]!))) {
    changes.push(`当前主题顺序 ${ids.join('、')}`)
  }
  return changes
}

function changes(previous: Snapshot, current: Snapshot): string | undefined {
  if (previous.scope !== current.scope || previous.daily !== current.daily) return undefined
  const directory = directoryChanges(previous.directory, current.directory)
  if (!directory) return undefined
  const fields: string[] = []
  const additions = emptyProfile()
  for (const field of Object.keys(PROFILE_FIELDS) as ProfileField[]) {
    if (previous.profile[field] === current.profile[field]) continue
    if (!current.profile[field]) return undefined
    if (!previous.profile[field]) additions[field] = current.profile[field]
    else fields.push(`${PROFILE_FIELDS[field].label}: ${JSON.stringify(current.profile[field])}`)
  }
  const updates: string[] = []
  const added = renderPersistentProfile(additions)
  if (added) updates.push(`画像新增字段\n${added}`)
  if (fields.length) updates.push(`画像字段以此为准\n${fields.join('\n')}`)
  if (directory.length) updates.push(`目录变化，仅供导航\n${directory.join('\n')}`)
  return updates.length ? updateHeader + updates.join('\n') : ''
}

function updateMessage(text: string) {
  return createUserMessage({ source: dshMessageSource('recall'), content: [{ type: 'text', text }] })
}

export class MemoryPromptUpdates {
  private readonly states = new WeakMap<Session, State>()
  private readonly plans = new WeakMap<Session, { signal: AbortSignal; snapshot: Snapshot; delta: string | undefined }>()

  prepare(session: Session, signal: AbortSignal, snapshot: Snapshot): Snapshot {
    const state = this.states.get(session)
    let delta: string | undefined
    const { nodes, contentGeneration } = session.surface
    if (state && nodes.length && session.eventAt(nodes[0]!)?.type === 'system/message') {
      const rewritten = state.generation !== contentGeneration
      if (state.pending) {
        const pending = state.pending
        const committed = nodes.slice(rewritten ? 0 : pending.start).find(seq => {
          const event = session.eventAt(seq)
          return event?.type === 'user/message' && event.data.id === pending.id
        })
        if (committed !== undefined) {
          state.latest = pending.next
          state.committed.push(committed)
        }
        delete state.pending
      }
      const visible = rewritten && state.committed.length ? new Set(nodes) : undefined
      if (!visible || state.committed.every(seq => visible.has(seq))) {
        state.generation = contentGeneration
        delta = changes(state.latest, snapshot)
      }
    }
    this.plans.set(session, { signal, snapshot, delta })
    return state && delta !== undefined ? state.base : snapshot
  }

  admit(session: Session, signal: AbortSignal) {
    const plan = this.plans.get(session)
    if (!plan || plan.signal !== signal || signal.aborted) return
    this.plans.delete(session)
    const { snapshot, delta } = plan
    if (delta === undefined) {
      const reset = session.surface.nodes.length > 0
      for (const seq of [...session.surface.nodes]) {
        if (!isMemoryUpdate(session.eventAt(seq), false)) continue
        session.append('user/message', updateMessage(retired), {
          surfaceOp: dshReplaceSurfaceOp(seq, seq), sourceEventSeqs: [seq],
        })
      }
      this.states.set(session, { base: snapshot, latest: snapshot, generation: session.surface.contentGeneration, committed: [] })
      return { reset }
    }
    if (!delta) return
    const message = updateMessage(delta)
    this.states.get(session)!.pending = { id: message.id, start: session.surface.nodes.length, next: snapshot }
    return { message }
  }
}
