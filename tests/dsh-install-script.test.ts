import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../scripts/verify-dsh-install.mjs', import.meta.url), 'utf8')

describe('DSH install verification failure probe', () => {
  it('supports representative and full matrix selection', () => {
    expect(source).toContain('manifest.dshWorkshop.compatibility.currentVersion')
    expect(source).toContain("process.env.DSH_MATRIX === 'representative'")
    expect(source).toContain('[...new Set([...historicalVersions, currentVersion])]')
  })

  it('reuses the shared isolate pins instead of a second override implementation', () => {
    expect(source).toContain('buildPinnedOverrides')
    expect(source).toContain('validateIsolateTree')
    expect(source).toContain('attachIsolatedCli')
    expect(source).not.toContain("overrides['@deepseek-ai/cordis-plugin-loader']")
  })
  it('checks plugin failures for every supported host', () => {
    expect(source).toContain('await verifyPluginFailureIsDetected(cli, root, dshEnv, version, profile)')
  })
})
