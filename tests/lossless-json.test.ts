import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { registerMemoryTools } from '../src/tools.js'
import { toLosslessJson } from '../src/lossless-json.js'

describe('tool JSON boundary', () => {
  it('cleans a registered ordinary tool result and passes the DSH 0.3 validator', async () => {
    const definitions = new Map<string, any>()
    const ctx = { tools: { register: (tool: any) => { definitions.set(tool.name, tool); return () => {} } }, on: () => {} }
    const circular: any = { nested: { missing: undefined, zero: -0, nan: NaN, positive: Infinity, negative: -Infinity }, array: [undefined], date: new Date('2020-01-01T00:00:00Z') }
    circular.self = circular
    registerMemoryTools(ctx as never, { agentMemoryEnabled: true, dailyNotesEnabled: false, updatePersistentProfileFromTool: async () => circular } as never)
    const value = await definitions.get('memory_write').execute({ action: 'profile', user_authorized: true, field: 'homeCity', value: 'x' }, { agent: { session: {} } })
    expect(value).toEqual({ nested: { zero: '-0', nan: 'NaN', positive: 'Infinity', negative: '-Infinity' }, array: [null], date: '2020-01-01T00:00:00.000Z', self: '[Circular]' })
    expect(JSON.parse(JSON.stringify(value))).toEqual(value)
    expect(toLosslessJson(undefined)).toBeNull()
    if (['0.3.0-rc.1', '0.3.0-rc.3'].includes(process.env.DSH_VERSION ?? '') && process.env.DSH_ROOT) {
      const hostRequire = createRequire(join(process.env.DSH_ROOT, 'package.json'))
      const { snapshotJsonValue } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-util-values')).href)
      expect(snapshotJsonValue(value)).toBeDefined()
    }
  })
})
