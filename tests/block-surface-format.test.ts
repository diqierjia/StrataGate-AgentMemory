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
      // Vary padding so JSON token rounding covers both equal and +1 migration cases.
      let sawIncrease = false
      for (let padding = 0; padding < 12; padding++) {
        const padded = { ...target, content: content + 'x'.repeat(padding) }
        const newText = renderBlockSurfaceMessage(padded)
        const oldText = newText.replace(/(Block: [^\n]+)\n\n/u, '$1 | Level: L2\n\n').replace(/\n\nLevel: L1$/u, '')
        const tokenCount = (text: string) => estimateTokens(JSON.stringify(createUserMessage({ content: [{ type: 'text', text }], source: buildDshMessageSource('0.2.0-rc.2') })))
        sawIncrease ||= tokenCount(newText) > tokenCount(oldText)
        expect(checkpointLevel(oldText)).toBe(2)
        expect(selectCompressedBlockSurfaceText(oldText, padded, block, 1, null, 4096)).toBe(newText)
      }
      expect(sawIncrease).toBe(true)
    } finally { await f.dispose() }
  })
})
