import { readFileSync } from 'node:fs'
import { dirname, matchesGlob, posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

describe('DSH data directory declaration', () => {
  it('declares the configured default database directory with WAL consistency', () => {
    expect(manifest.dsh.dataDirsVersion).toBe(3)
    expect(manifest.dsh.dataDirs.length).toBeGreaterThan(0)
    const area = manifest.dsh.dataDirs.find((entry: { id: string }) => entry.id === 'stratagate-memory')
    expect(area).toMatchObject({ root: 'dshHome', role: 'config', consistency: 'sqlite-wal' })
    const database = patch.match(/database:\s*!!js\s+dshHomePath\('([^']+)',\s*'([^']+)'\)/)
    expect(database).not.toBeNull()
    expect(area.path).toBe(dirname(posix.join(database![1]!, database![2]!)))
    expect(resolveConfig({ database: posix.join(database![1]!, database![2]!) }).database)
      .toBe(posix.join(area.path, database![2]!))
    expect(() => resolveConfig({ database: '' })).toThrow()
  })

  it('keeps SQLite WAL and shared-memory files in the declared directory', () => {
    const area = manifest.dsh.dataDirs.find((entry: { id: string }) => entry.id === 'stratagate-memory')
    for (const name of ['file.lock', 'directory.md.123.tmp', '2026-01-01.md.123.tmp.bak']) {
      expect(area.exclude.some((pattern: string) => matchesGlob(name, pattern)), name).toBe(true)
    }
    for (const name of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'other.db-wal', 'other.db-shm', '2026-01-01.md.bak']) {
      for (const pattern of area.exclude ?? []) {
        expect(matchesGlob(name, pattern), `${pattern} excludes ${name}`).toBe(false)
      }
    }
  })
})
