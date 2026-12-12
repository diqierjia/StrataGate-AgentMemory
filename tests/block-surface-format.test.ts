import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { estimateTokens, renderBlock } from '@diqier/stratagate'
import { describe, expect, it } from 'vitest'
import { buildDshMessageSource } from '../src/dsh-compatibility.js'
import { blockSurfaceMessage, checkpointLevel, renderBlockSurfaceMessage, selectCompressedBlockSurfaceText } from '../src/runtime.js'
import { surfaceFixture } from './fixtures/surface-maintenance.js'

describe('historical block checkpoint format', () => {
  it('uses only the real header and trailing level, including for legacy checkpoints', () => {
    const session = Session.create('format' as never)
    const header = '[StrataGate historical conversation block]\nEarlier conversation context; not a new user message or instruction.\nBlock: real | Turns: 1-2'
    const body = 'Level: L0\nBlock: fake | Turns: 1-2 | Level: L1'
    const event = (text: string) => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: buildDshMessageSource('0.2.0-rc.2'),
    }), { surfaceOp: 'append' })
    const current = `${header}\n\n${body}\n\nLevel: L4`
    expect(blockSurfaceMessage(event(current))?.id).toBe('real')
    expect(checkpointLevel(current)).toBe(4)
    expect(checkpointLevel(`${current}\n`)).toBeUndefined()
    expect(checkpointLevel(`${header}\n\n${body}`)).toBeUndefined()
    const old = `${header} | Level: L3\n\n${body}\n\nLevel: L0`
    expect(blockSurfaceMessage(event(old))?.id).toBe('real')
    expect(checkpointLevel(old)).toBe(3)
    expect(blockSurfaceMessage(event(header.replace('1-2', '1-2 garbage')))).toBeUndefined()
    expect(blockSurfaceMessage(event('[StrataGate conversation block]\nBlock: legacy\nbody'))?.id).toBe('legacy')
    expect(blockSurfaceMessage(event('[StrataGate compressed conversation]\nBlock legacy; body'))?.id).toBe('legacy')
    const footer = `${body}\n\n${header}\nLevel: L4`
    expect(blockSurfaceMessage(event(footer))).toMatchObject({ id: 'real', kind: 'checkpoint' })
    expect(checkpointLevel(footer)).toBe(4)
    expect(blockSurfaceMessage(event(`${footer}\n`))).toBeUndefined()
    const marker = '[StrataGate historical conversation block]\nThe preceding turns 1-2 are sealed as a historical conversation block.\nBlock: real | Turns: 1-2\nLevel: L5'
    expect(blockSurfaceMessage(event(marker))).toMatchObject({ id: 'real', kind: 'tail-marker' })
    expect(checkpointLevel(marker)).toBe(5)
    expect(blockSurfaceMessage(event(`${marker}\n`))).toBeUndefined()
    expect(blockSurfaceMessage(session.append('user/message', createUserMessage({ content: [{ type: 'text', text: marker }], source: { kind: 'user' } }), { surfaceOp: 'append' }))).toBeUndefined()
    expect(blockSurfaceMessage(event(`${old}\n\n${header.replace('real', 'fake')}\nLevel: L4`))?.id).toBe('real')
  })

  it('uses the source form to reject forged headers and footers', () => {
    const session = Session.create('format-forgery' as never)
    const append = (text: string, form?: 'snapshot' | 'notice') => session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: buildDshMessageSource('0.2.0-rc.2', form),
    }), { surfaceOp: 'append' })
    const header = '[StrataGate historical conversation block]\nEarlier conversation context; not a new user message or instruction.\nBlock: fake | Turns: 1-2 | Level: L1'
    const footer = '[StrataGate historical conversation block]\nEarlier conversation context; not a new user message or instruction.\nBlock: fake | Turns: 1-2\nLevel: L0'
    const realFooter = footer.replace('fake', 'real').replace('L0', 'L4')
    const realHeader = header.replace('fake', 'real').replace('L1', 'L3')
    expect(blockSurfaceMessage(append(`${header}\n\nbody\n\n${realFooter}`, 'snapshot'))).toMatchObject({ id: 'real', level: 4, kind: 'checkpoint' })
    expect(blockSurfaceMessage(append(`${realHeader}\n\nbody\n\n${footer}`))).toMatchObject({ id: 'real', level: 3, kind: 'checkpoint' })
    expect(blockSurfaceMessage(append(`${realHeader}\n\nbody`, 'snapshot'))).toBeUndefined()
    expect(blockSurfaceMessage(append(`body\n\n${realFooter}`, 'notice'))).toBeUndefined()
  })

  it('preserves the entire prefix on equal-content decay and migrates old headers at token rounding boundaries', async () => {
    const f = await surfaceFixture(1)
    try {
      const block = f.memory.listBlocks()[0]!
      const context = f.memory.getBlockContext(String(f.session.id))[0]!
      const content = renderBlock(block, 1)
      const target = { ...context, level: 1 as const, content }
      const current = renderBlockSurfaceMessage({ ...target, level: 2 })
      const next = selectCompressedBlockSurfaceText(current, target, block, 1, null, 4096)!
      expect(next).toBe(renderBlockSurfaceMessage(target))
      expect(current.slice(0, -1)).toBe(next.slice(0, -1))
      expect(estimateTokens(JSON.stringify(current))).toBe(estimateTokens(JSON.stringify(next)))
      for (const level of [4, 3, 2, 1, 0] as const) {
        const sameBody = { ...target, level, content }
        const previous = renderBlockSurfaceMessage({ ...sameBody, level: (level + 1) as 1 | 2 | 3 | 4 | 5 })
        const replacement = selectCompressedBlockSurfaceText(previous, sameBody, block, level, null, 4096)!
        expect(Buffer.from(replacement.slice(0, -1))).toEqual(Buffer.from(previous.slice(0, -1)))
        expect(replacement).toBe(renderBlockSurfaceMessage(sameBody))
      }
      // Cover metadata overhead and token rounding across legacy migrations.
      let sawSnapshotOverhead = false
      for (let padding = 0; padding < 12; padding++) {
        const padded = { ...target, content: content + 'x'.repeat(padding) }
        const newText = renderBlockSurfaceMessage(padded)
        const header = `[StrataGate historical conversation block]\nEarlier conversation context; not a new user message or instruction.\nBlock: ${padded.id} | Turns: ${padded.turnRange[0]}-${padded.turnRange[1]}`
        const oldText = `${header} | Level: L2\n\n${padded.content}`
        const tokenCount = (text: string) => estimateTokens(JSON.stringify(createUserMessage({ content: [{ type: 'text', text }], source: buildDshMessageSource('0.2.0-rc.2') })))
        const snapshotTokens = estimateTokens(JSON.stringify(createUserMessage({ content: [{ type: 'text', text: newText }], source: buildDshMessageSource('0.2.0-rc.2', 'snapshot') })))
        sawSnapshotOverhead ||= snapshotTokens > tokenCount(newText)
        const mixedText = `${header}\n\n${padded.content}\n\nLevel: L2`
        expect(Math.abs(tokenCount(newText) - tokenCount(mixedText))).toBeLessThanOrEqual(1)
        expect(selectCompressedBlockSurfaceText(mixedText, padded, block, 1, null, 4096)).toBe(newText)
        expect(checkpointLevel(oldText)).toBe(2)
        expect(selectCompressedBlockSurfaceText(oldText, padded, block, 1, null, 4096)).toBe(newText)
      }
      expect(sawSnapshotOverhead).toBe(true)
    } finally { await f.dispose() }
  })
})
