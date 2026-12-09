import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { dshMessageSource } from './dsh-compatibility.js'
import type { StrataGateRuntime } from './runtime.js'

interface Recovery {
  turn: number
  phase: 'closing' | 'awaiting-answer' | 'answer-complete' | 'degraded'
  pending: Set<string>
  remainingStops: number
  answerAttempts: number
  answerStep?: number
}

const MAX_ANSWER_ATTEMPTS = 3

function isCompleteAnswer(data: Extract<SessionEvent, { type: 'assistant/message' }>['data']): boolean {
  if (data.interrupted || data.message.content.some((block) => block.type === 'tool-call')) return false
  if (!data.message.content.some((block) => block.type === 'text' && block.text.trim().length > 0)) return false
  // DSH 0.2.0 embeds the terminal finish chunk in the durable message stream.
  // Older hosts without an embedded stream can still confirm visible text.
  const stream = data.stream ?? []
  for (let index = stream.length - 1; index >= 0; index--) {
    const record = stream[index]!
    if (record.type === 'chunk' && record.chunk.type === 'finish') return record.chunk.reason.kind === 'stop'
  }
  return true
}

const FINAL_ANSWER_INSTRUCTION = 'Resume the original real user request in this turn, not the plugin instructions. All omitted memory receipts have now been handled. Now produce the complete final user-facing answer as the last assistant text. If you already gave the answer before the receipts, restate it in full, preserving its supported facts, conclusions, and requested deliverables; do not merely refer to the earlier answer. Use only evidence actually adopted for that answer. Do not perform new retrieval or other tool work. Do not report batch closure, evidence-use bookkeeping, unresolvedBatchIds, or other StrataGate internal status; these are not the user\'s answer.'

/** Recover within the existing turn; never synthesize assistant log events. */
export function installRetrievalFinalization(ctx: Context, runtime: StrataGateRuntime): void {
  const recoveries = new WeakMap<Session, Recovery>()
  const degrade = (session: Session, recovery: Recovery, reason: string) => {
    const phase = recovery.phase
    const abandoned = runtime.abandonPendingBatches(session)
    recovery.phase = 'degraded'
    ctx.logger.warn(`stratagate-memory retrieval finalization degraded: session=${String(session.id)} turn=${recovery.turn} phase=${phase} reason=${reason} abandoned=${JSON.stringify(abandoned)} answerAttempts=${recovery.answerAttempts} remainingStops=${recovery.remainingStops}`)
  }
  const steer = (agent: Agent, text: string) => agent.steer(createUserMessage({
    content: [{ type: 'text', text }],
    source: dshMessageSource('instructions'),
  }))
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal?.aborted) return
    const pending = runtime.pendingBatchIds(agent.session)
    const recovery = recoveries.get(agent.session)
    if (recovery?.phase === 'degraded') {
      if (pending.length) degrade(agent.session, recovery, 'new-pending-after-degradation')
      return
    }
    if (pending.length === 0) {
      if (!recovery) return
      // Another stop listener may still steer. Keep confirmation until turn/end
      // so a later admitted step must produce its own complete final answer.
      if (recovery.phase === 'answer-complete') return
      if (recovery.answerAttempts >= MAX_ANSWER_ATTEMPTS) { degrade(agent.session, recovery, 'answer-attempts-exhausted'); return }
      steer(agent, FINAL_ANSWER_INSTRUCTION)
      return
    }
    if (recovery && recovery.phase !== 'closing') {
      degrade(agent.session, recovery, 'new-batch-during-answer'); return
    }
    // Bound cleanup even if the model keeps retrieving without settling batches.
    if (recovery && recovery.remainingStops === 0) {
      degrade(agent.session, recovery, 'cleanup-stops-exhausted'); return
    }
    if (recovery && ![...recovery.pending].some((id) => !pending.includes(id))) {
      degrade(agent.session, recovery, 'cleanup-no-progress'); return
    }
    recoveries.set(agent.session, { turn, phase: 'closing', pending: new Set(pending), remainingStops: recovery ? recovery.remainingStops - 1 : pending.length, answerAttempts: 0 })
    steer(agent, `StrataGate unresolved retrieval batches (assessment null means not assessed): ${JSON.stringify(runtime.pendingBatches(agent.session))}. For each batch: if its evidence is sufficient and will actually be used in the answer, complete any necessary memory_assess and call memory_record_use with batch_id and the actually adopted evidence_refs; do not repeat retrieval. If the batch was not adopted or its evidence is insufficient, close it directly with evidence_refs: []. Answer honestly using existing reliable information and express uncertainty where facts cannot be confirmed. This is the evidence-processing phase; after receipts you will be instructed to produce the complete answer.`)
  })

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    const recovery = context.agent && recoveries.get(context.agent.session)
    if (!recovery || !context.agent || context.signal?.aborted) return assembled
    if (recovery.phase === 'degraded') {
      if (runtime.needsRecordUse(context.agent.session)) degrade(context.agent.session, recovery, 'new-pending-after-degradation')
      return assembled
    }
    // Assembly runs after the entire tool step settles, including parallel calls.
    // Do not transition on an individual tools/result: a later call may create a batch.
    if (runtime.needsRecordUse(context.agent.session)) {
      if (recovery.phase !== 'closing') degrade(context.agent.session, recovery, 'new-batch-during-answer')
      return assembled
    }
    // Do not admit another request after an exhausted failed answer, including
    // tool-call output or other steering that bypassed the stop boundary.
    if (recovery.phase !== 'answer-complete' && recovery.answerAttempts >= MAX_ANSWER_ATTEMPTS) { degrade(context.agent.session, recovery, 'answer-attempts-exhausted'); return assembled }
    // The answer step cannot create another batch. The following turn regains tools.
    return { ...assembled, tools: [], contexts: [...assembled.contexts, { name: 'stratagate:final-answer-recovery', text: FINAL_ANSWER_INSTRUCTION }] }
  })
  ctx.on('session/event', (session, event) => {
    const recovery = recoveries.get(session)
    if (!recovery) return
    if (event.type === 'turn/end' && event.data.turn === recovery.turn) {
      recoveries.delete(session)
    } else if (recovery.phase === 'degraded') {
      return
    } else if (event.type === 'step/start' && event.data.turn === recovery.turn) {
      if (recovery.phase === 'closing' && runtime.needsRecordUse(session)) return
      // Count admitted steps, never diagnostics/prompt assemblies. Every later
      // step invalidates the previous candidate: the final text must be last.
      recovery.phase = 'awaiting-answer'
      recovery.answerStep = event.data.step
      recovery.answerAttempts++
    } else if (event.type === 'assistant/message' && event.data.turn === recovery.turn && event.data.step === recovery.answerStep) {
      recovery.phase = isCompleteAnswer(event.data) ? 'answer-complete' : 'awaiting-answer'
    } else if (event.type === 'assistant/attempt' && event.data.turn === recovery.turn && event.data.step === recovery.answerStep) {
      recovery.phase = 'awaiting-answer'
    }
  })
}
