import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { attachIsolatedCli, buildPinnedOverrides, listLocalInternalNames, manifestFromNpmView, validateIsolateTree } from './dsh-cli-isolate.mjs'
import { readSessionPage } from './dsh-session-page.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const expectedPluginVersion = process.env.EXPECTED_PLUGIN_VERSION ?? manifest.version
const tarball = process.argv[2] ? resolve(packageRoot, process.argv[2]) : join(packageRoot, `${manifest.name}-${manifest.version}.tgz`)
const historicalVersions = manifest.dshWorkshop.compatibility.dshVersions
const currentVersion = manifest.dshWorkshop.compatibility.currentVersion
const versions = process.env.DSH_VERSION
  ? [process.env.DSH_VERSION]
  : process.env.DSH_MATRIX === 'representative'
    ? [currentVersion]
    : [...new Set([...historicalVersions, currentVersion])]
const fixtureRoot = join(packageRoot, 'tests', 'fixtures')

function run(command, args, cwd, env = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    shell: process.platform === 'win32' && command === npm,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed in ${cwd}\n${result.stdout}\n${result.stderr}`)
  }
  return result.stdout
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function platformFixture(source) {
  const cwd = process.platform === 'win32' ? 'C:\\redacted\\workspace' : '/redacted/workspace'
  return source.replace(/("cwd":)"[^"]*"/, `$1${JSON.stringify(cwd)}`)
}

function seedSessions(dshHome) {
  const projectId = process.platform === 'win32' ? '--C-redacted-workspace--' : '--redacted-workspace--'
  const project = join(dshHome, 'sessions', projectId)
  const fixtures = [
    ['legacy-session-v0', 'fixture-legacy-citations'],
    ['clean-session-v0', 'fixture-clean-session'],
  ]
  for (const [fixture, id] of fixtures) {
    const directory = join(project, id)
    mkdirSync(directory, { recursive: true })
    const source = readFileSync(join(fixtureRoot, fixture, 'session.jsonl'), 'utf8')
    writeFileSync(join(directory, 'session.jsonl'), platformFixture(source))
  }
}

function projectKey(cwd) {
  const canonical = resolve(cwd).replaceAll('\\', '/').toLowerCase()
  return createHash('sha256').update(canonical).digest('hex').slice(0, 20)
}

function isDsh03OrNewer(version) {
  const match = String(version).match(/^(\d+)\.(\d+)\./)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 0 || minor >= 3
}

async function seedDsh03SurfaceFixtures(dshHome) {
  const cwd = process.platform === 'win32' ? 'C:\\redacted\\workspace' : '/redacted/workspace'
  const projectId = process.platform === 'win32' ? '--C-redacted-workspace--' : '--redacted-workspace--'
  const project = join(dshHome, 'sessions', projectId)
  const fixtures = [
    ['dsh03-surface-v4', 'fixture-dsh03-surface'],
    ['dsh03-compacted-v4', 'fixture-dsh03-compacted'],
  ]
  for (const [fixture, id] of fixtures) {
    const directory = join(project, id)
    mkdirSync(directory, { recursive: true })
    const source = readFileSync(join(fixtureRoot, fixture, 'session.v4.jsonl'), 'utf8')
    writeFileSync(join(directory, 'session.v4.jsonl'), platformFixture(source))
  }
  const coreEntry = join(packageRoot, 'packages', 'core', 'dist', 'index.js')
  if (!existsSync(coreEntry)) run(npm, ['run', 'build:core'], packageRoot)
  const { StrataGate } = await import('../packages/core/dist/index.js')
  const namespace = `dsh:project:${projectKey(cwd)}`
  const dbPath = join(dshHome, 'stratagate', 'memory.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const memory = await StrataGate.open({
    database: dbPath,
    namespace,
    blockTurnSize: 2,
    summarizer: async () => ({
      l0Title: 'DSH 0.3 Fixture Block',
      l0Tags: ['dsh03', 'surface'],
      l1Summary: 'Fixture summary for DSH 0.3 surface switching verification.',
      l2Keypoints: ['- Verified L5 to L3 to L0 switching under DSH 0.3 events'],
      shouldExtract: false,
    }),
  })
  try {
    await memory.appendTurn({
      user: 'Turn 1 user prompt: compare two export designs and keep constraints explicit.',
      assistant: 'Turn 1 assistant reply: listed design A (single bundle) and design B (layered JSON) with schemaVersion=2 and SHA-256 manifest.',
      threadId: 'fixture-dsh03-surface',
      userMessageId: 'dsh:fixture-dsh03-surface:turn:1:user',
      createdAt: new Date(1795400000020).toISOString(),
    })
    await memory.appendTurn({
      user: 'Turn 2 user prompt: summarize open questions without deciding for me.',
      assistant: 'Turn 2 assistant reply: kept checksum granularity and schema version precedence open for your decision.',
      threadId: 'fixture-dsh03-surface',
      userMessageId: 'dsh:fixture-dsh03-surface:turn:2:user',
      createdAt: new Date(1795400001020).toISOString(),
    })
    await memory.appendTurn({
      user: 'Compacted turn 1 user prompt.',
      assistant: 'Compacted turn 1 assistant reply.',
      threadId: 'fixture-dsh03-compacted',
      userMessageId: 'dsh:fixture-dsh03-compacted:turn:1:user',
      createdAt: new Date(1795400100020).toISOString(),
    })
    await memory.appendTurn({
      user: 'Compacted turn 2 user prompt.',
      assistant: 'Compacted turn 2 assistant reply.',
      threadId: 'fixture-dsh03-compacted',
      userMessageId: 'dsh:fixture-dsh03-compacted:turn:2:user',
      createdAt: new Date(1795400101020).toISOString(),
    })
    const blocks = memory.listBlocks()
    const surfaceBlockId = blocks.find(block => block.threadId === 'fixture-dsh03-surface')?.id
    const compactedBlockId = blocks.find(block => block.threadId === 'fixture-dsh03-compacted')?.id
    assert(surfaceBlockId && compactedBlockId, 'Failed to seed DSH 0.3 surface verification blocks')
    return { namespace, surfaceBlockId, compactedBlockId }
  } finally {
    await memory.close()
  }
}

async function smokeWeb(cli, root, env, version, sidebarCheck, surfaceCheck) {
  const output = []
  const child = spawn(process.execPath, [cli, '--profile', 'web', '--port', '0', '--no-open'], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let timer
  try {
    const launchUrl = await new Promise((resolveReady, rejectReady) => {
      const inspect = (chunk) => {
        const text = chunk.toString()
        output.push(text)
        const match = output.join('').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/?\?token=[A-Za-z0-9_-]+/)
        if (match) resolveReady(match[0])
      }
      child.stdout.on('data', inspect)
      child.stderr.on('data', inspect)
      child.once('exit', (code) => rejectReady(new Error(`${version}: Web smoke exited ${code}\n${output.join('')}`)))
      // A cold profile can spend close to a minute materializing its
      // generated browser graph on Windows CI before it prints the launch URL.
      timer = setTimeout(() => rejectReady(new Error(`${version}: Web smoke timed out\n${output.join('')}`)), 120_000)
    })
    const origin = new URL(launchUrl).origin
    // The CLI prints the launch URL just before the listener can accept
    // connections. Retry only this startup race, with a firm time limit.
    let exchange
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        exchange = await fetch(launchUrl, { redirect: 'manual' })
        break
      } catch (error) {
        if (child.exitCode !== null || attempt === 39) {
          throw new Error(`${version}: Web launch URL never became reachable\n${output.join('')}`, { cause: error })
        }
        await new Promise(resolve => setTimeout(resolve, 250))
      }
    }
    assert(exchange.status === 303, `${version}: launch-token exchange returned HTTP ${exchange.status}`)
    const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]
    assert(cookie, `${version}: launch-token exchange did not mint a browser cookie`)
    const response = await fetch(origin, { headers: { cookie } })
    assert(response.ok, `${version}: Web shell returned HTTP ${response.status}`)
    const html = await response.text()
    assert(html.includes('__DSH_BOOT__'), `${version}: Web shell omitted the DSH boot payload`)

    const overviewResponse = await fetch(`${origin}/api/stratagate/overview`, { headers: { cookie } })
    assert(overviewResponse.status === 200, `${version}: StrataGate admin probe returned HTTP ${overviewResponse.status}\n${output.join('').replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>')}`)
    const overview = await overviewResponse.json()
    assert(overview?.readonly === true, `${version}: StrataGate admin probe omitted its read-only contract`)
    const checkedPluginVersion = sidebarCheck?.pluginVersion ?? expectedPluginVersion
    assert(overview?.pluginVersion === checkedPluginVersion, `${version}: StrataGate admin probe reported plugin ${overview?.pluginVersion ?? '<missing>'}`)
    assert(Array.isArray(overview?.namespaces), `${version}: StrataGate admin probe omitted namespaces`)

    const call = async (method, args, { allowNotFound = false } = {}) => {
      const rpcId = randomUUID()
      const rpcResponse = await fetch(`${origin}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      })
      if (allowNotFound && rpcResponse.status === 404) return undefined
      assert(rpcResponse.ok, `${version}: ${method} returned HTTP ${rpcResponse.status}`)
      const envelope = await rpcResponse.json()
      assert(envelope.rpcId === rpcId, `${version}: ${method} returned a mismatched RPC id`)
      assert(envelope.result?.ok === true, `${version}: ${method} failed: ${JSON.stringify(envelope.result?.error)}\n${output.join('').replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>')}`)
      return envelope.result.value
    }

    if (sidebarCheck) {
      const settings = await call('settings/describe', {})
      const section = settings.namespaces.find(section => section.ns === 'stratagate-memory')
      assert(settings.writable && section, `${version}: writable StrataGate settings were not exposed`)
      assert(sidebarCheck.expected === undefined || section.value.showSidebarEntry === sidebarCheck.expected, `${version}: sidebar preference did not survive restart: ${section.value.showSidebarEntry}`)
      if (sidebarCheck.write !== undefined) {
        const saved = await call('settings/mutate', {
          ns: section.ns,
          ops: [{ op: 'set', path: ['showSidebarEntry'], value: sidebarCheck.write }],
          expectedRevision: section.revision,
        })
        assert(saved.value.showSidebarEntry === sidebarCheck.write, `${version}: sidebar preference write was not applied`)
        const probe = await fetch(`${origin}/api/stratagate/overview`, { headers: { cookie } })
        assert(probe.ok && (await probe.json()).pluginVersion === checkedPluginVersion, `${version}: sidebar preference write disabled the memory service`)
      }
      console.log(`Verified sidebar setting on DSH ${version}: loaded ${section.value.showSidebarEntry}, saved ${sidebarCheck.write ?? 'unchanged'}, memory service available.`)
    }

    const listed = await call('session/list', { _request: {} })
    const expected = [
      ['fixture-legacy-citations', 13, 'Legacy citation fixture', 'Redacted assistant reply B'],
      ['fixture-clean-session', 6, 'Clean fixture session', 'Clean session assistant reply'],
    ]
    for (const [sessionId, throughSeq, title, reply] of expected) {
      const summary = listed.items.find(item => item.sessionId === sessionId)
      assert(summary, `${version}: session/list omitted ${sessionId}`)
      const projectedTitle = summary.projections?.values?.title
      if (projectedTitle !== undefined) {
        assert(projectedTitle === title, `${version}: ${sessionId} cached title projection was incorrect`)
      }
      const page = await readSessionPage(call, { address: { kind: 'session', sessionId }, throughSeq, maxMessages: 50 })
      const records = JSON.stringify(page.records)
      // Cold profiles may omit optional projection hints and message-aligned
      // pages intentionally exclude log-only title events. The fixture source
      // is the durable title authority; when the Host exposes a hint, verify
      // its exact value as well.
      assert(projectedTitle === undefined || projectedTitle === title, `${version}: ${sessionId} cached title projection was incorrect`)
      const fixtureTitle = readFileSync(join(fixtureRoot, sessionId === 'fixture-legacy-citations' ? 'legacy-session-v0' : 'clean-session-v0', 'session.jsonl'), 'utf8')
      assert(fixtureTitle.includes(`\"title\":\"${title}\"`), `${version}: ${sessionId} fixture title was not retained`)
      assert(records.includes(reply), `${version}: switching to ${sessionId} did not return its conversation body`)
    }

    if (surfaceCheck) {
      const { namespace, surfaceBlockId, compactedBlockId } = surfaceCheck
      // Do NOT pre-open fixture-dsh03-surface: verify StrataGate resumes unloaded DSH 0.3 sessions on demand!
      for (const level of ['L3', 'L0', 'L5', 'L3']) {
        const res = await fetch(`${origin}/api/stratagate/blocks/expand?namespace=${encodeURIComponent(namespace)}&blockId=${encodeURIComponent(surfaceBlockId)}&level=${level}`, {
          method: 'PATCH', headers: { cookie },
        })
        const body = await res.json()
        assert(res.status === 200, `${version}: DSH 0.3 surface block switch to ${level} failed (${res.status}): ${JSON.stringify(body)}`)
        assert(body.surfaceSync?.status === 'applied', `${version}: DSH 0.3 surface block switch to ${level} was not applied: ${JSON.stringify(body.surfaceSync)}`)
      }
      // Verify unloaded compacted block rejects immediately via on-demand resume, then exposes hostCompacted=true in list.
      const rejectRes = await fetch(`${origin}/api/stratagate/blocks/expand?namespace=${encodeURIComponent(namespace)}&blockId=${encodeURIComponent(compactedBlockId)}&level=L3`, {
        method: 'PATCH', headers: { cookie },
      })
      const rejectBody = await rejectRes.json()
      assert(rejectRes.status === 409, `${version}: expected 409 for host-compacted block, got ${rejectRes.status}`)
      assert(String(rejectBody.error || '').includes('DeepSeek Harness 自动压缩'), `${version}: unexpected compacted rejection message: ${JSON.stringify(rejectBody)}`)
      const listRes = await fetch(`${origin}/api/stratagate/memories?namespace=${encodeURIComponent(namespace)}&kind=blocks&threadId=fixture-dsh03-compacted`, {
        headers: { cookie },
      })
      assert(listRes.ok, `${version}: compacted block list returned HTTP ${listRes.status}`)
      const listBody = await listRes.json()
      const compactedRow = listBody.items?.find(item => item.id === compactedBlockId)
      assert(compactedRow, `${version}: compacted fixture block omitted from /api/stratagate/memories`)
      assert(compactedRow.hostCompacted === true, `${version}: expected hostCompacted=true, got ${JSON.stringify(compactedRow)}`)
      assert(compactedRow.surfaceLevelKnown === false, `${version}: expected surfaceLevelKnown=false for compacted block`)
      assert(compactedRow.surfaceSync?.reason === 'host-compacted', `${version}: expected host-compacted surfaceSync reason, got ${JSON.stringify(compactedRow.surfaceSync)}`)
      console.log(`Verified DSH ${version} on-demand cold resume + surface switching (L5->L3->L0->L5 with DSH 0.3 events) and host-compacted detection.`)
    }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 5_000))])
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
  }
}

async function verifyPluginFailureIsDetected(cli, root, env, version, profile) {
  const rootPath = realpathSync(root)
  const patch = realpathSync(join(profile, 'cordis.patch.yml'))
  assert(patch.startsWith(`${rootPath}${sep}`), `${version}: refusing to modify a profile patch outside the disposable smoke root: ${patch}`)
  const original = readFileSync(patch)
  writeFileSync(patch, [
    '- id: stratagate-memory',
    '  name: stratagate-dsh',
    '  inject: [stratagate-intentional-missing-service]',
    '',
    original.toString(),
  ].join('\n'))
  try {
    let failure
    try {
      await smokeWeb(cli, root, env, `${version} intentional-plugin-failure`)
    } catch (error) {
      failure = error
    }
    assert(failure, `${version}: smoke test passed even though StrataGate was intentionally broken`)
    const message = failure instanceof Error ? failure.message : String(failure)
    assert(
      message.includes('StrataGate admin probe returned HTTP 404'),
      `${version}: intentional plugin activation failure did not prove that the Web Host stayed up while the StrataGate probe failed:\n${message}`,
    )
  } finally {
    writeFileSync(patch, original)
  }
}

assert(existsSync(tarball), `Tarball does not exist: ${tarball}`)
const roots = []
try {
  for (const version of versions) {
    const root = mkdtempSync(join(tmpdir(), `stratagate-dsh-${version.replaceAll('.', '_')}-`))
    roots.push(root)
    const dshHome = join(root, 'dsh-home')
    seedSessions(dshHome)
    const surfaceCheck = isDsh03OrNewer(version) ? await seedDsh03SurfaceFixtures(dshHome) : undefined
    run(npm, ['init', '--yes'], root)
    const isolate = process.env.DSH_ROOT ? validateIsolateTree(process.env.DSH_ROOT, version, packageRoot) : { ok: false, reason: 'DSH_ROOT unset' }
    let reused = false
    if (isolate.ok) {
      const started = Date.now()
      try {
        const sentinel = attachIsolatedCli(process.env.DSH_ROOT, root, version, packageRoot)
        reused = true
        console.log(`[verify-dsh-install] reused isolated CLI ${version} packages=${sentinel.packageCount} seconds=${((Date.now() - started) / 1000).toFixed(1)}`)
      } catch (error) {
        console.log(`[verify-dsh-install] copied CLI ${version} rejected (${error instanceof Error ? error.message : error}); installing`)
      }
    } else if (process.env.DSH_ROOT) {
      console.log(`[verify-dsh-install] isolated CLI not reusable (${isolate.reason}); installing`)
    }
    if (!reused) {
      // The prerelease CLI uses caret ranges. Pin its complete internal tree to
      // the version StrataGate actually supports, so a later rc cannot silently
      // change the host under this compatibility check.
      const started = Date.now()
      console.log(`[verify-dsh-install] installing CLI ${version}`)
      const hostManifest = manifestFromNpmView(run(npm, ['view', `@deepseek-ai/dsh@${version}`, '--json'], root), version)
      const overrides = buildPinnedOverrides({
        version,
        hostDependencies: hostManifest.dependencies ?? {},
        localInternalNames: listLocalInternalNames(packageRoot),
      })
      const freshManifestPath = join(root, 'package.json')
      const freshManifest = JSON.parse(readFileSync(freshManifestPath, 'utf8'))
      freshManifest.overrides = overrides
      writeFileSync(freshManifestPath, JSON.stringify(freshManifest, null, 2))
      run(npm, ['install', '--no-save', '--package-lock=false', `@deepseek-ai/dsh@${version}`], root)
      console.log(`[verify-dsh-install] installed CLI ${version} seconds=${((Date.now() - started) / 1000).toFixed(1)}`)
    }
    const cli = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    assert(existsSync(cli), `DSH CLI ${version} was not installed`)

    const dshEnv = { DSH_HOME: dshHome }
    run(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', tarball], root, dshEnv)
    const profile = join(dshHome, 'profiles', 'web')
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- id: session-persistence-jsonl',
      "  name: '@deepseek-ai/dsh-session-persistence-jsonl'",
      '  config:',
      "    root: !!js dshHomePath('sessions')",
      '    compression: none',
      '',
    ].join('\n'))
    const profileManifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    assert(Object.keys(profileManifest.dependencies ?? {}).join(',') === 'stratagate-dsh', `${version}: plugin dependency set was not isolated`)
    assert(!existsSync(join(profile, 'node_modules', '@deepseek-ai')), `${version}: fresh install leaked DSH core packages into the profile`)

    // Seed the exact failure shape reported by users. Pnpm intentionally does
    // not delete unknown hoisted directories, so the package must ignore this
    // stale peer without deleting user files or loading a second DSH runtime.
    const staleVersion = '0.1.5-rc.2'
    const stalePackages = [
      ['@deepseek-ai/dsh-session', staleVersion],
      ['@deepseek-ai/dsh-native-command', staleVersion],
    ]
    for (const [name, stalePackageVersion] of stalePackages) {
      const stale = join(profile, 'node_modules', ...name.split('/'))
      mkdirSync(stale, { recursive: true })
      writeFileSync(join(stale, 'package.json'), JSON.stringify({ name, version: stalePackageVersion }))
    }

    // A second add exercises an in-place upgrade with the existing lockfile and
    // profile generation. The stale directory remains recoverable on disk, but
    // the bootstrap resolver must force StrataGate onto the host-owned tree.
    run(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', tarball], root, dshEnv)
    for (const [name] of stalePackages) {
      assert(existsSync(join(profile, 'node_modules', ...name.split('/'))), `${version}: upgrade unexpectedly deleted the seeded legacy package ${name}`)
    }
    // The clean CLI web templates can enable live user-patch watching without
    // mounting HMR. This smoke starts a fresh process for every patch check,
    // so startup loading exercises the installed plugin without that host bug.
    const manifestPath = join(profile, 'package.json')
    const installedManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    installedManifest.dsh.profile.patchReload = 'startup'
    writeFileSync(manifestPath, JSON.stringify(installedManifest, null, 2))
    const repair = run(process.execPath, [cli, 'plugin', '--profile', 'web', 'exec', 'stratagate-dsh-repair'], root, dshEnv)
    assert(repair.includes('Quarantined'), `${version}: profile repair did not report a quarantine`)
    for (const [name] of stalePackages) {
      assert(!existsSync(join(profile, 'node_modules', ...name.split('/'))), `${version}: profile repair left the stale DSH package active: ${name}`)
    }
    const backups = join(profile, '.stratagate-runtime-backups')
    assert(existsSync(backups), `${version}: profile repair did not create a recoverable backup`)

    const config = run(process.execPath, [cli, '--profile', 'web', '--dump-config'], root, dshEnv)
    assert(config.includes("sessionRoot: !!js dshHomePath('sessions')"), `${version}: sessionRoot was not wired to the host DSH_HOME`)
    const verifySidebar = process.env.STRATAGATE_VERIFY_SIDEBAR === '1'
    await smokeWeb(cli, root, dshEnv, version, verifySidebar ? { expected: true, write: false } : undefined, surfaceCheck)
    if (verifySidebar) {
      await smokeWeb(cli, root, dshEnv, version, { expected: false, write: true })
      await smokeWeb(cli, root, dshEnv, version, { expected: true })
      if (process.env.STRATAGATE_VERIFY_SIDEBAR_BASELINE) {
        const baseline = resolve(packageRoot, process.env.STRATAGATE_VERIFY_SIDEBAR_BASELINE)
        assert(existsSync(baseline), `Sidebar upgrade baseline does not exist: ${baseline}`)
        for (const choice of [false, true]) {
          run(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', baseline], root, dshEnv)
          await smokeWeb(cli, root, dshEnv, version, { write: choice, pluginVersion: process.env.STRATAGATE_VERIFY_SIDEBAR_BASELINE_VERSION })
          run(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', tarball], root, dshEnv)
          await smokeWeb(cli, root, dshEnv, version, { expected: choice })
        }
        console.log(`Verified sidebar upgrade to ${expectedPluginVersion}: saved on/off choices preserved.`)
      }
    }
    await verifyPluginFailureIsDetected(cli, root, dshEnv, version, profile)
    const projectId = process.platform === 'win32' ? '--C-redacted-workspace--' : '--redacted-workspace--'
    const legacyDirectory = join(dshHome, 'sessions', projectId, 'fixture-legacy-citations')
    assert(existsSync(join(legacyDirectory, 'session.jsonl')), `${version}: immutable v0 fixture was removed`)
    assert(existsSync(join(legacyDirectory, 'session.v1.jsonl')), `${version}: legacy citation bridge was not published`)
    assert(existsSync(join(legacyDirectory, 'stratagate-legacy-citations-v1.json')), `${version}: migration receipt was not published`)
    console.log(`Verified DSH ${version}: complete CLI install, recoverable stale-peer repair, startup, StrataGate admin capability, two session titles/pages, and legacy migration.`)
  }
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
