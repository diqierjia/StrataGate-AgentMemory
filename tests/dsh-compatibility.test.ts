import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import { satisfies } from 'semver'
import {
  buildDshReplaceSurfaceOp,
  buildDshMessageSource,
  assertCompatibleDshRuntime,
  classifyDshRuntime,
  assertDshHostContract,
  dshToolSchemas,
  type DshRuntimePackageVersions,
} from '../src/dsh-compatibility.js'

const common = {
  '@deepseek-ai/cordis': '4.0.2',
  '@deepseek-ai/schemastery': '3.18.2',
} as const

function versions(version: string): DshRuntimePackageVersions {
  const dsh03VendorFamily = satisfies(version, '>=0.3.0-0 <0.4.0-0', { includePrerelease: true })
  const dsh022VendorFamily = (() => {
    try {
      return satisfies(version, '>=0.2.2-0 <0.3.0-0', { includePrerelease: true })
    } catch {
      return false
    }
  })()
  return {
    ...common,
    ...(!['0.1.2-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1'].includes(version)
      ? dsh03VendorFamily
        ? { '@deepseek-ai/cordis': '4.2.0', '@deepseek-ai/schemastery': '3.20.0' }
        : dsh022VendorFamily
        ? { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/schemastery': '3.19.0' }
        : { '@deepseek-ai/cordis': '4.0.4', '@deepseek-ai/schemastery': '3.18.4' }
      : {}),
    '@deepseek-ai/dsh-agent-default-model': version,
    '@deepseek-ai/dsh-client-ui-conversation': version,
    '@deepseek-ai/dsh-llm': version,
    '@deepseek-ai/dsh-native-command': version,
    '@deepseek-ai/dsh-session': version,
    '@deepseek-ai/dsh-session-format': version === '0.1.2-rc.1' ? '<missing>' : version,
    '@deepseek-ai/dsh-session-format-catalog': version === '0.1.2-rc.1' ? '<missing>' : version,
    '@deepseek-ai/dsh-session-format-v0-to-v1': version === '0.1.2-rc.1' ? '<missing>' : version,
    '@deepseek-ai/dsh-settings': version,
    '@deepseek-ai/dsh-system-prompt': version,
    '@deepseek-ai/dsh-tools': version,
  }
}

describe('DSH runtime compatibility', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

  it.each(['0.2.0-alpha.1', '0.2.0-alpha.99', '0.2.0-beta.3', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.0-rc.99', '0.2.0', '0.2.0+build.1', '0.2.1-rc.1', '0.2.1', '0.2.2-beta.1', '0.2.2-rc.1', '0.2.99', '0.2.99+build.1', '0.3.0-rc.1', '0.3.0-rc.3'])('passes the real host installation check for DSH %s', (version) => {
    expect(evaluatePluginCompatibility(manifest, {}, version)).toBeUndefined()
  })

  it.each(['0.1.1', '0.1.2-rc.1', '0.1.3', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1'])('fails the real host installation check below the supported DSH baseline: %s', (version) => {
    // Exercise the peer fallback used by older hosts even when engines.dsh exists.
    const rejected = evaluatePluginCompatibility({ ...manifest, engines: { node: manifest.engines.node } }, {}, version)
    expect(rejected?.runtimeVersion).toBe(version)
    const requirements = Reflect.get(rejected!, 'peers') ?? Reflect.get(rejected!, 'requirements')
    expect(Object.keys(requirements)).toHaveLength(11)
  })

  it.each(['0.5.0-0', '0.5.0', '1.0.0', '2.0.0-rc.1'])('rejects unverified API generations at installation and startup: %s', (version) => {
    expect(evaluatePluginCompatibility(manifest, {}, version)?.runtimeVersion).toBe(version)
    expect(() => classifyDshRuntime(versions(version))).toThrow(/unsupported or mixed core runtime/)
  })

  it('uses bounded continuous ranges for peer declarations and keeps the lockfile in sync', () => {
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
    expect(lock.packages[''].peerDependencies).toEqual(manifest.peerDependencies)
    expect(lock.packages[''].engines).toEqual(manifest.engines)
    expect(manifest.engines.dsh).toBe('>=0.1.7-rc.1 <0.5.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/cordis']).toBe('~4.0.4 || ~4.1.0 || ~4.2.0 || ~4.3.1-alpha.1 || ~4.3.0')
    expect(manifest.peerDependencies['@deepseek-ai/schemastery']).toBe('~3.18.4 || ~3.19.0 || ~3.20.0 || ~3.21.1-alpha.1 || ~3.21.0')
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      expect(range).toBe('>=0.1.7-rc.1 <0.5.0-0')
    }
  })

  it.each(['0.1.7-rc.1', '0.1.7-rc.2', '0.1.7'])('preserves supported peer ranges for DSH %s', (version) => {
    expect(evaluatePluginCompatibility(manifest, {}, version)).toBeUndefined()
  })

  it('accepts the 0.4 alpha host with prerelease-aware ranges', () => {
    const actual = { ...versions('0.4.0-alpha.1'), '@deepseek-ai/cordis': '4.2.2-alpha.3', '@deepseek-ai/schemastery': '3.20.2-alpha.3' }
    expect(classifyDshRuntime(actual).warnings).toBeUndefined()
    expect(() => classifyDshRuntime({ ...actual, '@deepseek-ai/dsh-tools': '0.3.0-rc.5' })).toThrow(/mixed core runtime/)
    expect(classifyDshRuntime({ ...versions('0.4.1-alpha.1'), '@deepseek-ai/cordis': '4.3.1-alpha.1', '@deepseek-ai/schemastery': '3.21.1-alpha.1' }).warnings).toBeUndefined()
    for (const v of ['0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0', '0.4.0-rc.2', '0.4.1-alpha.1']) {
      expect(evaluatePluginCompatibility(manifest, {}, v)).toBeUndefined()
      for (const [name, range] of Object.entries(manifest.peerDependencies)) if (name.startsWith('@deepseek-ai/dsh-')) expect(satisfies(v, range as string, { includePrerelease: true })).toBe(true)
      expect(satisfies(v, manifest.engines.dsh, { includePrerelease: true })).toBe(true)
    }
    for (const [name, values] of Object.entries({ cordis: ['4.2.2-alpha.3', '4.2.2', '4.2.9'], schemastery: ['3.20.2-alpha.3', '3.20.2', '3.20.9'] }))
      for (const v of values) expect(satisfies(v, manifest.peerDependencies['@deepseek-ai/' + name], { includePrerelease: true })).toBe(true)
  })

  it('accepts the actual 0.1.7-rc.1 host family', () => {
    expect(classifyDshRuntime(versions('0.1.7-rc.1')).cliVersion).toBe('0.1.7-rc.1')
  })

  it('accepts the actual 0.1.7-rc.2 host family', () => {
    expect(classifyDshRuntime(versions('0.1.7-rc.2')).cliVersion).toBe('0.1.7-rc.2')
  })

  it('accepts a coherent later 0.1.7 host with compatible Cordis and Schemastery patches', () => {
    const future = {
      ...versions('0.1.7-rc.3'),
      '@deepseek-ai/cordis': '4.0.5',
      '@deepseek-ai/schemastery': '3.18.5',
    }
    expect(classifyDshRuntime(future).cliVersion).toBe('0.1.7-rc.3')
    expect(classifyDshRuntime(versions('0.1.7')).cliVersion).toBe('0.1.7')
  })

  it('accepts a later DSH patch while rejecting a mixed future runtime', () => {
    expect(classifyDshRuntime(versions('0.1.8')).cliVersion).toBe('0.1.8')
    const mixed = { ...versions('0.1.7-rc.3'), '@deepseek-ai/dsh-tools': '0.1.7-rc.2' }
    expect(() => classifyDshRuntime(mixed)).toThrow(/unsupported or mixed core runtime/)
  })

  it.each(['0.2.0-0', '0.2.0-alpha.1', '0.2.0-alpha.99', '0.2.0-beta.3', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.0-rc.99', '0.2.0', '0.2.0+build.1', '0.2.0-alpha.1+build.2', '0.2.1-alpha.1', '0.2.1-rc.1', '0.2.1', '0.2.2-beta.1', '0.2.2-rc.1', '0.2.99', '0.2.99+build.1'])('accepts the complete coherent DSH %s family', (version) => {
    expect(classifyDshRuntime(versions(version)).cliVersion).toBe(version)
  })

  it.each(['0.1.1', '0.1.2-rc.1', '0.1.3', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1', '<missing>', '0.2.0-', '0.2.0-alpha..1', '0.2.0-alpha.01', '0.2.0+', '0.2.0+build..1', '00.2.1'])('rejects unsupported or malformed DSH %s', (version) => {
    expect(() => classifyDshRuntime(versions(version))).toThrow(/unsupported or mixed core runtime/)
  })

  it('keeps DSH 0.2.0 core versions coherent and requires compatible vendor patches', () => {
    expect(classifyDshRuntime({ ...versions('0.2.0-rc.99'), '@deepseek-ai/cordis': '4.0.5', '@deepseek-ai/schemastery': '3.18.5' }).cliVersion).toBe('0.2.0-rc.99')
    for (const change of [
      { '@deepseek-ai/dsh-tools': '0.2.0-rc.1' },
      { '@deepseek-ai/dsh-native-command': '0.1.7-rc.2' },
      { '@deepseek-ai/dsh-session': '<missing>' },
      { '@deepseek-ai/cordis': '4.0.3' },
      { '@deepseek-ai/cordis': '4.1.0' },
      { '@deepseek-ai/schemastery': '3.18.3' },
      { '@deepseek-ai/schemastery': '3.19.0' },
    ]) {
      expect(() => classifyDshRuntime({ ...versions('0.2.0-rc.2'), ...change })).toThrow(/unsupported or mixed core runtime/)
    }
  })

  it('accepts the DSH 0.2.2 vendor family and rejects the previous family', () => {
    expect(classifyDshRuntime(versions('0.2.2-rc.1')).cliVersion).toBe('0.2.2-rc.1')
    expect(() => classifyDshRuntime({
      ...versions('0.2.2-rc.1'),
      '@deepseek-ai/cordis': '4.0.4',
      '@deepseek-ai/schemastery': '3.18.4',
    })).toThrow(/unsupported or mixed core runtime/)
  })

  it('accepts the 0.3 vendor family and rejects mixed vendors', () => {
    expect(classifyDshRuntime(versions('0.3.0-rc.1')).cliVersion).toBe('0.3.0-rc.1')
    expect(() => classifyDshRuntime({ ...versions('0.3.0-rc.1'), '@deepseek-ai/cordis': '4.1.0' })).toThrow(/unsupported or mixed core runtime/)
    expect(() => classifyDshRuntime({ ...versions('0.3.0-rc.1'), '@deepseek-ai/schemastery': '3.19.0' })).toThrow(/unsupported or mixed core runtime/)
  })

  const sessionFormatPackages = [
    '@deepseek-ai/dsh-session-format',
    '@deepseek-ai/dsh-session-format-catalog',
    '@deepseek-ai/dsh-session-format-v0-to-v1',
  ] as const

  it('includes installed Session Format peers in the runtime compatibility report', () => {
    const installed = assertCompatibleDshRuntime()
    for (const name of sessionFormatPackages) {
      expect(installed.packageVersions[name]).toBeTypeOf('string')
      if (!installed.cliVersion.startsWith('0.1.')) {
        expect(installed.packageVersions[name]).toBe(installed.packageVersions['@deepseek-ai/dsh-session'])
      }
    }
  })

  it.each(sessionFormatPackages)('rejects mixed Session Format peer %s on newer hosts', (name) => {
    for (const version of ['0.2.0-rc.2', '0.1.7-rc.2']) {
      const mixed = { ...versions('0.2.1-rc.1'), [name]: version }
      expect(() => classifyDshRuntime(mixed)).toThrow(/unsupported or mixed core runtime/)
      expect(() => classifyDshRuntime(mixed)).toThrow(`${name}@${version}`)
    }
  })

  it.each(sessionFormatPackages)('rejects a missing Session Format peer %s on newer hosts', (name) => {
    const missing = { ...versions('0.2.1-rc.1'), [name]: '<missing>' }
    expect(() => classifyDshRuntime(missing)).toThrow(`${name}@<missing>`)
    const omitted: Partial<DshRuntimePackageVersions> = { ...versions('0.2.1-rc.1') }
    delete omitted[name]
    expect(() => classifyDshRuntime(omitted as DshRuntimePackageVersions)).toThrow(/unsupported or mixed core runtime/)
  })

  it.each(['0.1.7-rc.1', '0.1.7-rc.2', '0.1.7-rc.3', '0.1.7'])('preserves older runtime rules when Session Format peers are absent on DSH %s', (version) => {
    const older = {
      ...versions(version),
      ...Object.fromEntries(sessionFormatPackages.map((name) => [name, '<missing>'])),
    }
    expect(classifyDshRuntime(older).cliVersion).toBe(version)
  })

  it('rejects a future runtime with an incompatible Cordis or Schemastery version', () => {
    expect(() => classifyDshRuntime({ ...versions('0.1.7-rc.3'), '@deepseek-ai/cordis': '4.1.0' }))
      .toThrow(/unsupported or mixed core runtime/)
    expect(() => classifyDshRuntime({ ...versions('0.1.7-rc.3'), '@deepseek-ai/schemastery': '3.19.0' }))
      .toThrow(/unsupported or mixed core runtime/)
  })

  it('rejects a host family that is missing a required package', () => {
    const missing = { ...versions('0.1.7-rc.1'), '@deepseek-ai/dsh-tools': '<missing>' }
    expect(() => classifyDshRuntime(missing)).toThrow(/unsupported or mixed core runtime/)
    expect(() => classifyDshRuntime(missing)).toThrow(/dsh-tools@<missing>/)
  })

  it('rejects a mixed native-command runtime', () => {
    const mixed = { ...versions('0.1.7-rc.2'), '@deepseek-ai/dsh-native-command': '0.1.7-rc.1' }
    expect(() => classifyDshRuntime(mixed)).toThrow(/unsupported or mixed core runtime/)
    expect(() => classifyDshRuntime(mixed)).toThrow(/dsh-native-command@0\.1\.7-rc\.1/)
  })

  it('uses the producer-owned source kind from DSH 0.1.7 onward', () => {
    expect(buildDshMessageSource('0.2.2-rc.1', 'snapshot')).toEqual({ kind: 'plugin:stratagate-memory', form: 'snapshot' })
    expect(buildDshMessageSource('0.1.7-rc.1')).toEqual({ kind: 'plugin:stratagate-memory' })
    expect(buildDshMessageSource('0.1.7-rc.2')).toEqual({ kind: 'plugin:stratagate-memory' })
    expect(buildDshMessageSource('0.1.7-rc.3')).toEqual({ kind: 'plugin:stratagate-memory' })
    expect(buildDshMessageSource('0.1.7')).toEqual({ kind: 'plugin:stratagate-memory' })
    expect(buildDshMessageSource('0.1.7-rc.1', 'instructions')).toEqual({ kind: 'plugin:stratagate-memory', form: 'instructions' })
    for (const version of ['0.2.0-alpha.1', '0.2.0-beta.1', '0.2.0-rc.2', '0.2.0', '0.2.0+build.1', '0.2.1-rc.1', '0.2.99']) {
      expect(buildDshMessageSource(version, 'instructions')).toEqual({ kind: 'plugin:stratagate-memory', form: 'instructions' })
    }
  })

  it('uses each host version\'s native surface replacement shape', () => {
    expect(buildDshReplaceSurfaceOp('0.1.7-rc.1', 2, 5)).toEqual({ op: 'replace', startSeq: 2, endSeq: 5 })
    expect(buildDshReplaceSurfaceOp('0.1.7-rc.2', 2, 5)).toEqual({ op: 'replace', startSeq: 2, endSeq: 5 })
    expect(buildDshReplaceSurfaceOp('0.2.0-rc.2', 2, 5)).toEqual({ op: 'replace', startSeq: 2, endSeq: 5 })
    expect(buildDshReplaceSurfaceOp('0.2.1-rc.1', 2, 5)).toEqual({ op: 'replace', startSeq: 2, endSeq: 5 })
  })
})

describe('DSH host interface preflight', () => {
  function host() {
    return {
      tools: { register: vi.fn(), get: vi.fn(), schemas: vi.fn() },
      systemPrompt: { section: vi.fn() },
      llm: { stream: vi.fn(), listProviders: vi.fn() },
      agentDefaultModel: { currentSelection: vi.fn() },
    }
  }

  it('accepts supported interfaces without invoking them', () => {
    const ctx = host()
    assertDshHostContract(ctx as unknown as Parameters<typeof assertDshHostContract>[0])
    for (const service of Object.values(ctx)) {
      for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled()
    }
  })

  it('rejects a host without either tool schema interface', () => {
    const ctx = host()
    Reflect.set(ctx.tools, 'schemas', undefined)
    expect(() => assertDshHostContract(ctx as unknown as Parameters<typeof assertDshHostContract>[0])).toThrow('tools.schemas or tools.getAll')
    Reflect.set(ctx.tools, 'getAll', vi.fn())
    expect(() => assertDshHostContract(ctx as unknown as Parameters<typeof assertDshHostContract>[0])).not.toThrow()
  })

  it.each([
    ['tools', 'register'], ['tools', 'get'], ['systemPrompt', 'section'],
    ['llm', 'stream'], ['llm', 'listProviders'], ['agentDefaultModel', 'currentSelection'],
  ] as const)('rejects a missing %s.%s even when package versions are supported', (service, method) => {
    const ctx = host()
    Reflect.set(ctx[service], method, 'changed-interface')
    expect(() => assertDshHostContract(ctx as unknown as Parameters<typeof assertDshHostContract>[0]))
      .toThrow(`${service}.${method}`)
  })
})


describe('DSH tool schema compatibility', () => {
  it('reads scoped 0.3 entries and projects only model schema fields', () => {
    const agent = {}
    const getAll = vi.fn(() => [{ name: 'memory_search_events', description: 'Search', parameters: { type: 'object' }, execute: () => {}, output: {} }])
    expect(dshToolSchemas({ getAll }, agent)).toEqual([{ name: 'memory_search_events', description: 'Search', parameters: { type: 'object' } }])
    expect(getAll).toHaveBeenCalledWith(agent)
  })
  it('retains the legacy schemas API and rejects missing APIs', () => {
    const schemas = vi.fn(() => [{ name: 'memory_assess' }])
    expect(dshToolSchemas({ schemas }, {})).toEqual([{ name: 'memory_assess', description: undefined, parameters: undefined }])
    expect(() => dshToolSchemas({}, {})).toThrow(/missing tools.schemas and tools.getAll/)
  })

  it('allows coherent newer DSH generations and compatible minor vendor bumps with warnings instead of bricking startup', () => {
    const coherent040: DshRuntimePackageVersions = {
      ...versions('0.4.0-rc.1'),
      '@deepseek-ai/cordis': '4.4.0',
      '@deepseek-ai/schemastery': '3.22.0',
    }
    const classified040 = classifyDshRuntime(coherent040)
    expect(classified040.cliVersion).toBe('0.4.0-rc.1')
    expect(classified040.warnings?.length).toBeGreaterThan(0)
    expect(classifyDshRuntime({ ...coherent040, '@deepseek-ai/schemastery': '3.21.0' }).warnings?.length).toBeGreaterThan(0)
    expect(classifyDshRuntime({ ...coherent040, '@deepseek-ai/cordis': '4.3.0' }).warnings?.length).toBeGreaterThan(0)

    const newerVendorOn03: DshRuntimePackageVersions = {
      ...versions('0.3.0-rc.4'),
      '@deepseek-ai/cordis': '4.3.2',
      '@deepseek-ai/schemastery': '3.22.0',
    }
    const classifiedVendor = classifyDshRuntime(newerVendorOn03)
    expect(classifiedVendor.cliVersion).toBe('0.3.0-rc.4')
    expect(classifiedVendor.warnings?.length).toBeGreaterThan(0)

    // Still rejects mixed DSH core packages even on newer versions.
    expect(() => classifyDshRuntime({
      ...coherent040,
      '@deepseek-ai/dsh-tools': '0.3.0-rc.4',
    })).toThrow(/unsupported or mixed core runtime/)

    // Still rejects incompatible vendor major versions.
    expect(() => classifyDshRuntime({
      ...coherent040,
      '@deepseek-ai/cordis': '5.0.0',
    })).toThrow(/unsupported or mixed core runtime/)
  })
})
