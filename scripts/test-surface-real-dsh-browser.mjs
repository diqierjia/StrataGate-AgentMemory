import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import * as zlib from 'node:zlib'
import { chromium } from 'playwright-core'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixtureRoot = join(packageRoot, 'tests', 'fixtures')

function fileSha256(filePath) {
  return existsSync(filePath) ? createHash('sha256').update(readFileSync(filePath)).digest('hex') : null
}

function projectKey(cwd) {
  const canonical = resolve(cwd).replaceAll('\\', '/').toLowerCase()
  return createHash('sha256').update(canonical).digest('hex').slice(0, 20)
}

function resolveBrowserExecutable() {
  const candidates = [
    process.env.STRATAGATE_BROWSER_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function resolveLatestDshLauncher() {
  // Prefer the newest installed desktop DSH runtime (0.3.x) over old repo devDependencies.
  if (process.env.DSH_EXE && process.env.DSH_CLI && existsSync(process.env.DSH_EXE) && existsSync(process.env.DSH_CLI)) {
    return {
      mode: 'desktop-asar',
      command: process.env.DSH_EXE,
      prefixArgs: ['--expose-internals', process.env.DSH_CLI],
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      label: process.env.DSH_EXE,
    }
  }
  const desktopRoots = [
    process.env.DSH_DESKTOP_ROOT,
    'C:\\DDDDDDDDDDDDDDDDDDDD\\DeepseekHarness',
    join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness'),
  ].filter(Boolean)
  for (const root of desktopRoots) {
    const exe = join(root, 'DeepSeek Harness.exe')
    const cli = join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    if (existsSync(exe)) {
      return {
        mode: 'desktop-asar',
        command: exe,
        prefixArgs: ['--expose-internals', cli],
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
        label: exe,
      }
    }
  }
  if (process.env.DSH_ROOT) {
    const cli = join(process.env.DSH_ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (existsSync(cli)) {
      return { mode: 'node-cli', command: process.execPath, prefixArgs: [cli], extraEnv: {}, label: cli }
    }
  }
  const localCli = join(packageRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  assert(existsSync(localCli), 'No DSH CLI found. Install desktop DeepSeek Harness or set DSH_EXE/DSH_CLI or DSH_ROOT.')
  return { mode: 'node-cli', command: process.execPath, prefixArgs: [localCli], extraEnv: {}, label: localCli }
}

function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' })
  } else {
    try { process.kill(-pid, 'SIGKILL') } catch {}
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function runDshSync(launcher, args, env, cwd) {
  const result = spawnSync(launcher.command, [...launcher.prefixArgs, ...args], {
    cwd,
    env: { ...process.env, ...launcher.extraEnv, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    throw new Error(`dsh ${args.join(' ')} failed (exit ${result.status})\n${result.stdout}\n${result.stderr}`)
  }
  return result.stdout
}

function readSessionEvents(sessionDir) {
  for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd', 'session.v3.jsonl', 'session.jsonl.zstd', 'session.jsonl']) {
    const fp = join(sessionDir, name)
    if (!existsSync(fp)) continue
    const raw = fp.endsWith('.zstd')
      ? zlib.zstdDecompressSync(readFileSync(fp)).toString('utf8')
      : readFileSync(fp, 'utf8')
    return { file: fp, events: raw.split('\n').filter(Boolean).map((line) => JSON.parse(line)) }
  }
  return null
}

function indexSessionDirs(sessionsRoot) {
  const map = new Map()
  if (!existsSync(sessionsRoot)) return map
  for (const ws of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const wsDir = join(sessionsRoot, ws.name)
    for (const entry of readdirSync(wsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      map.set(entry.name, { workspaceFolder: ws.name, dir: join(wsDir, entry.name) })
    }
  }
  return map
}

function classifyRealSessionBlocks(dbPath, sessionMap) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const blocks = db.prepare(`
      SELECT namespace, id, sequence, thread_id, start_turn, end_turn, pointer_current_level, surface_current_level, l0_title
      FROM blocks
      WHERE thread_id IS NOT NULL AND l0_title IS NOT NULL
      ORDER BY created_at DESC
    `).all()
    const switchable = []
    const compacted = []
    const cache = new Map()
    for (const block of blocks) {
      const loc = sessionMap.get(block.thread_id)
      if (!loc) continue
      let parsed = cache.get(block.thread_id)
      if (!parsed) {
        parsed = readSessionEvents(loc.dir)
        cache.set(block.thread_id, parsed || false)
      }
      if (!parsed) continue
      const events = parsed.events
      let hasCompaction = false
      const compactedSeqs = new Set()
      let hasDsh03PluginEvents = false
      let open = null
      const humanTurns = []
      for (const e of events) {
        if (e.type === 'compaction/summary') {
          hasCompaction = true
          for (const seq of e.data?.shadowedSeqs ?? []) compactedSeqs.add(seq)
        }
        if (e.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint') {
          hasCompaction = true
          for (const seq of e.sourceEventSeqs ?? []) compactedSeqs.add(seq)
        }
        if (e.type === 'user/message' && ['skill-catalog', 'latest-reminder', 'model-selection', 'ptc-mode', 'context-workbench', 'agent-instructions'].includes(e.data?.source?.kind)) {
          hasDsh03PluginEvents = true
        }
        if (e.type === 'turn/start') open = { turn: e.data.turn, start: e.seq, human: false }
        else if (e.type === 'turn/end' && open && open.turn === e.data.turn) {
          if (open.human) humanTurns.push({ turn: open.turn, start: open.start, end: e.seq })
          open = null
        } else if (open && e.type === 'user/message' && e.data?.source?.kind === 'user') {
          open.human = true
        }
      }
      const firstTurn = humanTurns.find((t) => t.turn === block.start_turn)
      const lastTurn = humanTurns.find((t) => t.turn === block.end_turn)
      const blockCompacted = Boolean(
        hasCompaction && firstTurn && lastTurn && [...compactedSeqs].some((seq) => seq >= firstTurn.start && seq <= lastTurn.end),
      )
      if (blockCompacted) {
        compacted.push({ block, loc })
      } else if (!hasCompaction && firstTurn && lastTurn) {
        switchable.push({ block, loc, hasDsh03PluginEvents })
      }
    }
    switchable.sort((a, b) => Number(b.hasDsh03PluginEvents) - Number(a.hasDsh03PluginEvents))
    return { switchable, compacted }
  } finally {
    db.close()
  }
}

async function seedFallbackFixtures(dshHome) {
  const cwd = process.platform === 'win32' ? 'C:\\redacted\\workspace' : '/redacted/workspace'
  const projectId = process.platform === 'win32' ? '--C-redacted-workspace--' : '--redacted-workspace--'
  const sessionsRoot = join(dshHome, 'sessions', projectId)
  const fixtures = [
    ['dsh03-surface-v4', 'fixture-dsh03-surface'],
    ['dsh03-compacted-v4', 'fixture-dsh03-compacted'],
  ]
  for (const [fixture, sessionId] of fixtures) {
    const dir = join(sessionsRoot, sessionId)
    mkdirSync(dir, { recursive: true })
    const content = readFileSync(join(fixtureRoot, fixture, 'session.v4.jsonl'), 'utf8')
      .replace(/("cwd":)"[^"]*"/, `$1${JSON.stringify(cwd)}`)
    writeFileSync(join(dir, 'session.v4.jsonl'), content)
  }
  const { StrataGate } = await import('../packages/core/dist/index.js')
  const namespace = `dsh:project:${projectKey(cwd)}`
  const dbPath = join(dshHome, 'stratagate', 'memory.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const memory = await StrataGate.open({
    database: dbPath,
    namespace,
    blockTurnSize: 2,
    summarizer: async () => ({
      l0Title: 'DSH 0.3 Fallback Surface Block',
      l0Tags: ['dsh03', 'surface'],
      l1Summary: 'Fallback summary for DSH 0.3 surface verification.',
      l2Keypoints: ['- Verified L5 to L3 to L0 switching'],
      shouldExtract: false,
    }),
  })
  try {
    await memory.appendTurn({
      user: 'Turn 1 user prompt: compare two export designs and keep constraints explicit.',
      assistant: 'Turn 1 assistant reply: listed design A (single bundle) and design B (layered JSON).',
      threadId: 'fixture-dsh03-surface',
      userMessageId: 'dsh:fixture-dsh03-surface:turn:1:user',
      createdAt: new Date(1795400000020).toISOString(),
    })
    await memory.appendTurn({
      user: 'Turn 2 user prompt: summarize open questions without deciding for me.',
      assistant: 'Turn 2 assistant reply: kept checksum granularity and schema version precedence open.',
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
    return {
      namespace,
      switchBlock: blocks.find((b) => b.threadId === 'fixture-dsh03-surface'),
      compactedBlock: blocks.find((b) => b.threadId === 'fixture-dsh03-compacted'),
    }
  } finally {
    await memory.close()
  }
}

async function startIsolatedDshWeb(launcher, dshHome, cwd) {
  const output = []
  const child = spawn(launcher.command, [...launcher.prefixArgs, '--profile', 'web', '--port', '0', '--no-open'], {
    cwd,
    env: { ...process.env, ...launcher.extraEnv, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let timer
  try {
    const launchUrl = await new Promise((resolveReady, rejectReady) => {
      const inspect = (chunk) => {
        output.push(chunk.toString())
        const match = output.join('').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/?\?token=[A-Za-z0-9_-]+/)
        if (match) resolveReady(match[0])
      }
      child.stdout.on('data', inspect)
      child.stderr.on('data', inspect)
      child.once('exit', (code) => rejectReady(new Error(`DSH web exited ${code}\n${output.join('')}`)))
      timer = setTimeout(() => rejectReady(new Error(`DSH web timed out\n${output.join('')}`)), 120_000)
    })
    clearTimeout(timer)
    let exchange
    for (let i = 0; i < 40; i++) {
      try {
        exchange = await fetch(launchUrl, { redirect: 'manual' })
        break
      } catch {
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    assert(exchange && exchange.status === 303, `Expected 303 from launchUrl, got ${exchange?.status}`)
    const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]
    assert(cookie, 'Launch token did not mint browser cookie')
    return { child, launchUrl, origin: new URL(launchUrl).origin, cookie }
  } catch (err) {
    clearTimeout(timer)
    killTree(child.pid)
    throw err
  }
}

async function rpcCall(origin, cookie, method, args) {
  const rpcId = randomUUID()
  const res = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
  })
  assert(res.ok, `RPC ${method} HTTP ${res.status}`)
  const env = await res.json()
  assert(env.result?.ok === true, `RPC ${method} failed: ${JSON.stringify(env.result?.error)}`)
  return env.result.value
}

async function main() {
  const { values } = parseArgs({
    options: {
      tarball: { type: 'string' },
      'no-browser': { type: 'boolean', default: false },
      fixtures: { type: 'boolean', default: false },
    },
  })
  const launcher = resolveLatestDshLauncher()
  console.log(`[test:e2e-surface-real] Using DSH launcher: ${launcher.label}`)

  const realDsh = join(homedir(), '.dsh')
  const realDb = join(realDsh, 'stratagate', 'memory.db')
  const hasRealDb = !values.fixtures && existsSync(realDb)
  const beforeHashes = hasRealDb
    ? { db: fileSha256(realDb), wal: fileSha256(`${realDb}-wal`), shm: fileSha256(`${realDb}-shm`) }
    : null

  const root = mkdtempSync(join(tmpdir(), 'stratagate-surface-real-dsh-'))
  const dshHome = join(root, 'dsh-home')
  let dsh
  let browser
  try {
    let tarball = values.tarball ? resolve(values.tarball) : ''
    if (!tarball) {
      if (!existsSync(join(packageRoot, 'dist', 'plugin.js')) || !existsSync(join(packageRoot, 'dist', 'client.js'))) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        const b = spawnSync(npmCmd, ['run', 'build:dsh'], { cwd: packageRoot, stdio: 'inherit', shell: process.platform === 'win32' })
        assert.equal(b.status, 0, 'npm run build:dsh failed')
      }
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const pack = spawnSync(npmCmd, ['pack', '--json', '--ignore-scripts', '--pack-destination', root], {
        cwd: packageRoot, encoding: 'utf8', shell: process.platform === 'win32',
      })
      assert.equal(pack.status, 0, `npm pack failed:\n${pack.stderr}`)
      const jsonStart = Math.max(pack.stdout.lastIndexOf('\n['), pack.stdout.startsWith('[') ? 0 : -1)
      const packed = JSON.parse(pack.stdout.slice(jsonStart).trim())[0]
      tarball = join(root, basename(packed.filename))
    }
    assert(existsSync(tarball), `Tarball not found: ${tarball}`)

    let switchTargets = []
    let compactedTarget = null
    let usedRealDb = false

    if (hasRealDb) {
      // SQLite may create WAL/SHM files even for a read-only connection. Copy
      // first, then inspect only the shadow so the user's database is untouched.
      const sgDir = join(dshHome, 'stratagate')
      mkdirSync(sgDir, { recursive: true })
      for (const suffix of ['', '-wal', '-shm']) {
        const src = realDb + suffix
        if (existsSync(src)) cpSync(src, join(sgDir, `memory.db${suffix}`))
      }
      const sessionMap = indexSessionDirs(join(realDsh, 'sessions'))
      const classified = classifyRealSessionBlocks(join(sgDir, 'memory.db'), sessionMap)
      if (classified.switchable.length > 0) {
        usedRealDb = true
        const realDaily = join(realDsh, 'stratagate', 'daily')
        if (existsSync(realDaily)) cpSync(realDaily, join(sgDir, 'daily'), { recursive: true })

        switchTargets = classified.switchable.slice(0, 3)
        compactedTarget = classified.compacted[0] ?? null
        const toCopy = [...switchTargets, ...(compactedTarget ? [compactedTarget] : [])]
        const copied = new Set()
        for (const item of toCopy) {
          if (copied.has(item.block.thread_id)) continue
          copied.add(item.block.thread_id)
          const dst = join(dshHome, 'sessions', item.loc.workspaceFolder, item.block.thread_id)
          mkdirSync(dirname(dst), { recursive: true })
          cpSync(item.loc.dir, dst, { recursive: true })
        }
        console.log(`[test:e2e-surface-real] Shadowed real memory.db + ${copied.size} real sessions (switchable=${switchTargets.length}, compacted=${compactedTarget ? 1 : 0})`)
      }
    }

    if (!usedRealDb) {
      for (const suffix of ['', '-wal', '-shm']) rmSync(join(dshHome, 'stratagate', `memory.db${suffix}`), { force: true })
      console.log('[test:e2e-surface-real] Real DB/sessions unavailable; seeding realistic DSH 0.3 v4 fixtures')
      const seeded = await seedFallbackFixtures(dshHome)
      switchTargets = [{ block: { id: seeded.switchBlock.id, thread_id: seeded.switchBlock.threadId, namespace: seeded.namespace, l0_title: seeded.switchBlock.l0Title }, hasDsh03PluginEvents: true }]
      compactedTarget = { block: { id: seeded.compactedBlock.id, thread_id: seeded.compactedBlock.threadId, namespace: seeded.namespace, l0_title: seeded.compactedBlock.l0Title } }
    }

    runDshSync(launcher, ['plugin', '--profile', 'web', 'add', tarball], { DSH_HOME: dshHome }, root)
    const profileDir = join(dshHome, 'profiles', 'web')
    const manifestPath = join(profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh.profile.patchReload = 'startup'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    if (!usedRealDb) {
      writeFileSync(join(profileDir, 'cordis.patch.yml'), [
        '- id: session-persistence-jsonl',
        "  name: '@deepseek-ai/dsh-session-persistence-jsonl'",
        '  config:',
        "    root: !!js dshHomePath('sessions')",
        '    compression: none',
        '',
      ].join('\n'))
    }

    dsh = await startIsolatedDshWeb(launcher, dshHome, root)
    const overview = await (await fetch(`${dsh.origin}/api/stratagate/overview`, { headers: { cookie: dsh.cookie } })).json()
    assert.equal(overview.readonly, true, 'StrataGate admin overview unavailable')
    console.log(`[test:e2e-surface-real] Connected to DSH web (${dsh.origin}), StrataGate v${overview.pluginVersion}`)

    // Do NOT pre-open sessions via session/rename: verify StrataGate resumes unloaded real DSH 0.3 sessions on demand!
    // 1. Verify every real switchable block can freely switch L5 -> L3 -> L0 -> L5 immediately from a cold DSH process
    for (const item of switchTargets) {
      const { namespace, id, thread_id: threadId } = item.block
      for (const level of ['L3', 'L0', 'L5', 'L3']) {
        const res = await fetch(`${dsh.origin}/api/stratagate/blocks/expand?namespace=${encodeURIComponent(namespace)}&blockId=${encodeURIComponent(id)}&level=${level}`, {
          method: 'PATCH', headers: { cookie: dsh.cookie },
        })
        const body = await res.json()
        assert.equal(res.status, 200, `${threadId}/${id} -> ${level} failed (${res.status}): ${JSON.stringify(body)}`)
        assert.equal(body.surfaceSync?.status, 'applied', `${threadId}/${id} -> ${level} was not applied: ${JSON.stringify(body.surfaceSync)}`)
      }
      console.log(`[test:e2e-surface-real] PASS cold-resumed switchable block ${id} (${threadId}, dsh03Events=${item.hasDsh03PluginEvents}): L3 -> L0 -> L5 -> L3 applied`)
    }

    // 2. Verify cold host-compacted block rejects with DSH compaction reason on demand, then exposes hostCompacted=true
    if (compactedTarget) {
      const { namespace, id, thread_id: threadId } = compactedTarget.block
      const expRes = await fetch(`${dsh.origin}/api/stratagate/blocks/expand?namespace=${encodeURIComponent(namespace)}&blockId=${encodeURIComponent(id)}&level=L3`, {
        method: 'PATCH', headers: { cookie: dsh.cookie },
      })
      const expBody = await expRes.json()
      assert.equal(expRes.status, 409, `Expected 409 for host-compacted ${id}, got ${expRes.status}`)
      assert.match(expBody.error || '', /DeepSeek Harness 自动压缩/, `Expected DSH compaction message, got: ${expBody.error}`)

      const listRes = await fetch(`${dsh.origin}/api/stratagate/memories?namespace=${encodeURIComponent(namespace)}&kind=blocks&threadId=${encodeURIComponent(threadId)}`, {
        headers: { cookie: dsh.cookie },
      })
      const listBody = await listRes.json()
      const row = listBody.items?.find((b) => b.id === id)
      assert(row, `Compacted block ${id} missing from /api/stratagate/memories`)
      assert.equal(row.hostCompacted, true, `Expected hostCompacted=true for ${id}`)
      assert.equal(row.surfaceLevelKnown, false, `Expected surfaceLevelKnown=false for ${id}`)
      assert.equal(row.surfaceSync?.reason, 'host-compacted', `Expected host-compacted sync reason for ${id}`)
      console.log(`[test:e2e-surface-real] PASS cold-resumed host-compacted block ${id} (${threadId}): hostCompacted=true, clean 409 rejection`)
    }

    // 3. Optional headless Playwright UI smoke on the live DSH web UI (including one-click jump to conversation)
    if (!values['no-browser']) {
      browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true })
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' })
      const page = await context.newPage()
      await page.goto(dsh.launchUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      for (const name of ['继续', '稍后配置']) {
        const b = page.getByRole('button', { name, exact: true }).first()
        try {
          await b.waitFor({ state: 'visible', timeout: 5000 })
          await b.click()
          await page.waitForTimeout(300)
        } catch {}
      }
      if (await page.locator('[class*="_mask"]').count()) {
        await page.keyboard.press('Escape').catch(() => {})
        await page.waitForTimeout(300)
      }
      const sgBtn = page.getByRole('button', { name: 'StrataGate 记忆' }).first()
      await sgBtn.waitFor({ state: 'visible', timeout: 15_000 })
      await sgBtn.click()
      await page.waitForTimeout(1200)
      const shortTab = page.locator('button, [role="tab"]').filter({ hasText: '会话记忆' }).first()
      await shortTab.waitFor({ state: 'visible', timeout: 15_000 })
      await shortTab.click()
      await page.waitForTimeout(1200)
      if (compactedTarget) {
        const workspace = page.locator('select.sg-project-select')
        const conversations = page.locator('select[aria-label="当前对话"]')
        const targetThread = compactedTarget.block.thread_id
        const targetNamespace = compactedTarget.block.namespace
        const hasTarget = async () => conversations.locator('option').evaluateAll((options, id) => options.some((option) => option.value === id), targetThread)
        if (!(await hasTarget())) {
          const workspaceOptions = await workspace.locator('option').evaluateAll((options) => options.map((option) => option.value))
          if (workspaceOptions.includes(targetNamespace)) {
            await workspace.selectOption(targetNamespace)
            await page.waitForFunction(({ id }) => Array.from(document.querySelectorAll('select[aria-label="当前对话"] option')).some((option) => option.value === id), { id: targetThread }, { timeout: 10_000 }).catch(() => {})
          }
        }
        const diagnostics = `workspace=${await workspace.inputValue().catch(() => '<missing>')}, conversationOptions=${await conversations.locator('option').count()}, jumpExists=${await page.locator('button.sg-conversation-jump').count() > 0}, targetWorkspace=${targetNamespace}, targetThread=${targetThread}`
        assert(await hasTarget(), `Target conversation missing from current workspace: ${diagnostics}`)
        await conversations.selectOption(targetThread)
        await page.waitForTimeout(1000)
        const bodyText = await page.locator('body').innerText()
        assert(bodyText.includes('已压缩'), `Expected UI to render 已压缩 for host-compacted block; ${diagnostics}`)
      }
      // Verify one-click jump button navigates back to the selected conversation
      const jumpBtn = page.locator('button.sg-conversation-jump').first()
      const diagnostics = `workspace=${await page.locator('select.sg-project-select').inputValue().catch(() => '<missing>')}, conversationOptions=${await page.locator('select[aria-label="当前对话"] option').count()}, jumpExists=${await jumpBtn.count() > 0}`
      assert(await jumpBtn.count(), `Conversation jump unavailable: ${diagnostics}`)
      await jumpBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await jumpBtn.click()
      await page.waitForTimeout(1500)
      const memoryUiVisible = await page.locator('[data-testid="stratagate-memory-ui"]').isVisible().catch(() => false)
      assert.equal(memoryUiVisible, false, 'Expected 前往对话 button to navigate away from StrataGate memory panel into the conversation')
      console.log('[test:e2e-surface-real] PASS headless browser UI + 前往对话 navigation verification')
    }
  } finally {
    try {
      if (browser) await browser.close().catch(() => {})
      if (dsh?.child?.pid) killTree(dsh.child.pid)
      await new Promise((r) => setTimeout(r, 600))
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
    } finally {
      if (hasRealDb) {
        const afterHashes = { db: fileSha256(realDb), wal: fileSha256(`${realDb}-wal`), shm: fileSha256(`${realDb}-shm`) }
        assert.deepEqual(afterHashes, beforeHashes, 'CRITICAL: Real memory.db hash changed during isolated test!')
        console.log('[test:e2e-surface-real] PASS real memory.db SHA-256 unchanged.')
      }
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
