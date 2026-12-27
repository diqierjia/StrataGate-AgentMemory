import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as zlib from 'node:zlib'
import { chromium } from 'playwright-core'

const root = resolve('.')
const outputDir = resolve(process.env.STRATAGATE_DSH_E2E_OUTPUT || '.artifacts/dsh-agent-e2e')
mkdirSync(outputDir, { recursive: true })

function fileSha256(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}
function computeProjectKey(cwd) {
  const canonical = resolve(cwd).split('\\').join('/').toLowerCase()
  return createHash('sha256').update(canonical).digest('hex').slice(0, 20)
}
function resolveBrowserLaunchOptions() {
  const candidates = [
    process.env.STRATAGATE_BROWSER_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return { executablePath: c, headless: true }
  return { headless: true }
}
function resolveDshNodeExecPath() {
  if (typeof zlib.createZstdCompress === 'function') return process.execPath
  const candidates = [
    process.env.STRATAGATE_DSH_NODE,
    join(homedir(), 'AppData', 'Local', 'npm-cache', '_npx', '387698761821791d', 'node_modules', 'node', 'bin', 'node.exe'),
    join(homedir(), '.workbuddy', 'binaries', 'node', 'versions', '22.22.2-6', 'node.exe'),
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  return process.execPath
}

if (!existsSync(join(root, 'dist', 'index.js')) || !existsSync(join(root, 'dist', 'client.js'))) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const b = spawnSync(npmCmd, ['run', 'build:dsh'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
  assert.equal(b.status, 0, 'npm run build:dsh failed')
}

const defaultRealDb = join(homedir(), '.dsh', 'stratagate', 'memory.db')
const requestedRealDb = process.env.STRATAGATE_REAL_DB ? resolve(process.env.STRATAGATE_REAL_DB) : defaultRealDb
const hasRealDb = existsSync(requestedRealDb)
const forceShadow = process.env.STRATAGATE_E2E_SHADOW === '1' || process.argv.includes('--shadow')

function canWriteDirectory(dirPath) {
  try {
    mkdirSync(dirPath, { recursive: true })
    const probe = join(dirPath, `.e2e-write-probe-${process.pid}`)
    writeFileSync(probe, 'ok')
    rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

const realStratagateDir = dirname(requestedRealDb)
assert.ok(forceShadow, 'Set STRATAGATE_E2E_SHADOW=1; this test must never write the real database')
const useLiveDb = false
const dbMode = useLiveDb ? 'live' : 'shadow'

const tempRoot = mkdtempSync(join(tmpdir(), 'stratagate-dsh-agent-e2e-'))
const dshHome = join(tempRoot, 'dsh-home')
mkdirSync(dshHome, { recursive: true })

let activeDbPath
let backupPath = null
if (useLiveDb) {
  activeDbPath = requestedRealDb
  const backupDir = join(homedir(), '.dsh', 'stratagate-backups')
  if (canWriteDirectory(backupDir)) {
    backupPath = join(backupDir, 'memory-pre-e2e-latest.db')
    for (const s of ['', '-wal', '-shm']) {
      if (existsSync(requestedRealDb + s)) cpSync(requestedRealDb + s, backupPath + s)
    }
  }
} else {
  const shadowStratagateDir = join(dshHome, 'stratagate')
  activeDbPath = join(shadowStratagateDir, 'memory.db')
  const shadowDailyDir = join(shadowStratagateDir, 'daily')
  mkdirSync(shadowStratagateDir, { recursive: true })
  if (hasRealDb) {
    for (const s of ['', '-wal', '-shm']) {
      if (existsSync(requestedRealDb + s)) cpSync(requestedRealDb + s, activeDbPath + s)
    }
    const realDailyDir = join(dirname(requestedRealDb), 'daily')
    if (existsSync(realDailyDir)) cpSync(realDailyDir, shadowDailyDir, { recursive: true })
  }
}

let workspacePath = join(tempRoot, 'DH')
let workspaceTitle = 'DH'
const userWorkspaceFile = join(homedir(), '.dsh', 'storages', 'workspace.json')
if (existsSync(userWorkspaceFile)) {
  try {
    const first = Object.values(JSON.parse(readFileSync(userWorkspaceFile, 'utf8'))?.tables?.workspaces ?? {})[0]
    if (first?.path && existsSync(first.path)) {
      workspacePath = first.path
      workspaceTitle = first.title || 'DH'
    }
  } catch {}
}
if (!existsSync(workspacePath)) mkdirSync(workspacePath, { recursive: true })

const targetNamespace = `dsh:project:${computeProjectKey(workspacePath)}`
if (!existsSync(activeDbPath)) {
  const { StrataGate } = await import('../packages/core/dist/index.js')
  const seeded = await StrataGate.open({ database: activeDbPath, namespace: targetNamespace, blockTurnSize: 2 })
  await seeded.appendTurn({ user: '梳理 StrataGate 端到端测试与 Evidence Gate 闭环方案', assistant: '已记录真实 DeepSeek Harness 会话记忆与检索门禁机制', threadId: 'seed-1' })
  await seeded.appendTurn({ user: '确认每日工作笔记与长期事件检索协同', assistant: '支持 memory_search 与 memory_daily 在同一会话内协同', threadId: 'seed-1' })
  await seeded.close()
}

const E2E_BASELINE_PREFIX = '[E2E测试] 长期记忆与跨轮引用累计基线'
// Migrate the selected test database before taking its baseline.
const { StrataGate: BaselineStorage } = await import('../packages/core/dist/index.js')
const baselineStorage = await BaselineStorage.open({ database: activeDbPath, namespace: targetNamespace })
await baselineStorage.close()
const dbInspect = new DatabaseSync(activeDbPath)
const spaceBefore = dbInspect.prepare(`SELECT current_turn, revision FROM memory_spaces WHERE namespace = ?`).get(targetNamespace) || { current_turn: 0, revision: 0 }
const existingE2eEvents = dbInspect.prepare(`
  SELECT id, title, summary, mention_count, last_adopted_turn, last_retrieved_at, updated_at
  FROM memory_items WHERE namespace = ? AND kind = 'fact' AND status = 'active' AND title LIKE ?
  ORDER BY updated_at DESC
`).all(targetNamespace, `${E2E_BASELINE_PREFIX}%`)
const existingE2eEvent = existingE2eEvents[0] || null
const duplicateE2eIds = existingE2eEvents.slice(1).map((e) => e.id)

let historicalEvents = dbInspect.prepare(`
  SELECT id, title, summary, mention_count, last_adopted_turn, last_retrieved_at
  FROM memory_items WHERE namespace = ? AND kind = 'fact' AND legacy_pool = 'events' AND status = 'active' AND title NOT LIKE '[E2E测试]%'
  ORDER BY mention_count DESC, updated_at DESC LIMIT 5
`).all(targetNamespace)
if (historicalEvents.length === 0) {
  historicalEvents = dbInspect.prepare(`
    SELECT id, title, summary, mention_count, last_adopted_turn, last_retrieved_at
    FROM memory_items WHERE kind = 'fact' AND legacy_pool = 'events' AND status = 'active' AND title NOT LIKE '[E2E测试]%'
    ORDER BY mention_count DESC, updated_at DESC LIMIT 5
  `).all()
}
const allEventsSnapshotBefore = dbInspect.prepare(`
  SELECT id, title, mention_count, last_adopted_turn, last_retrieved_at FROM memory_items WHERE namespace = ? AND kind = 'fact'
`).all(targetNamespace)
const totalEventsBefore = Number(dbInspect.prepare(`SELECT COUNT(*) AS c FROM memory_items WHERE namespace = ? AND kind = 'fact' AND status = 'active'`).get(targetNamespace)?.c ?? 0)
const totalReceiptsBefore = Number(dbInspect.prepare(`SELECT COUNT(*) AS c FROM usage_receipts WHERE namespace = ?`).get(targetNamespace)?.c ?? 0)
dbInspect.close()

assert.ok(historicalEvents.length >= 1, 'Database must have at least one active historical event')
const primaryHistEvent = historicalEvents[0]
const secondaryHistEvent = historicalEvents[1] || historicalEvents[0]

const prevRunMatch = String(existingE2eEvent?.title || existingE2eEvent?.summary || '').match(/累计第\s*(\d+)\s*次/)
const cumulativeRunNumber = prevRunMatch ? Number(prevRunMatch[1]) + 1 : (existingE2eEvent ? Number(existingE2eEvent.mention_count || 1) + 1 : 1)
const expandTargetEvent = existingE2eEvent || secondaryHistEvent

const searchKeyword = 'StrataGate'
const suffix = Date.now().toString(36)
const e2eBaselineTitle = `${E2E_BASELINE_PREFIX}（累计第 ${cumulativeRunNumber} 次实测）`
const dailyNoteTitle = `[E2E测试] 长期引用与记忆演进实测 #${cumulativeRunNumber} (${suffix})`

const llmTelemetry = {
  requests: 0,
  systemPromptSawStrataGate: false,
  declaredToolNames: [],
  toolCallsIssued: [],
  toolResultsReceived: [],
  batch1Id: null,
  batch2Id: null,
  adoptedBatch1Refs: [],
  adoptedBatch2Refs: [],
  allAdoptedEventIds: [],
  e2eBaselineEventId: existingE2eEvent?.id || null,
  e2eBaselineAction: existingE2eEvent ? 'memory_write.update' : 'memory_write.create',
}

function parseToolMessages(messages) {
  const results = []
  for (const msg of messages || []) {
    if (msg.role === 'tool') {
      const raw = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content) ? msg.content.map((c) => c?.text || '').join('') : ''
      let parsed = null
      try { parsed = JSON.parse(raw) } catch {}
      results.push({ tool_call_id: msg.tool_call_id, raw, parsed })
    }
  }
  return results
}

function writeSseToolCall(res, model, callId, name, argsObj) {
  const id = `chatcmpl-${randomUUID()}`
  const argsJson = JSON.stringify(argsObj)
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  const chunks = [
    { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argsJson } }] }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 32, total_tokens: 152 } },
  ]
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeSseText(res, model, text) {
  const id = `chatcmpl-${randomUUID()}`
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  const chunks = [
    { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 48, total_tokens: 228 } },
  ]
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

const llmServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'stratagate-e2e-driver', object: 'model' }] }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const model = body.model || 'stratagate-e2e-driver'
    const messages = body.messages || []
    const toolNames = Array.isArray(body.tools) ? body.tools.map((t) => t?.function?.name || t?.name).filter(Boolean) : []
    if (toolNames.includes('stratagate_decide_external_memory')) {
      writeSseToolCall(res, model, 'call_decider_add', 'stratagate_decide_external_memory', {
        action: 'ADD',
        existingEventIds: [],
        reason: '[E2E测试] 新增独立的端到端测试长期基线记忆。',
        confidence: 0.99,
      })
      return
    }
    const hasMemoryTools = Array.isArray(body.tools) && body.tools.some((t) => (t?.function?.name || t?.name) === 'memory_search')
    if (!hasMemoryTools) {
      writeSseText(res, model, `[E2E测试] 长期记忆引用演进 #${cumulativeRunNumber}`)
      return
    }
    llmTelemetry.requests += 1
    const sysText = messages.filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
    if (sysText.includes('memory_search') || sysText.includes('StrataGate') || sysText.includes('Evidence Gate')) {
      llmTelemetry.systemPromptSawStrataGate = true
    }
    llmTelemetry.declaredToolNames = (body.tools || []).map((t) => t?.function?.name || t?.name).filter(Boolean)
    const toolResults = parseToolMessages(messages)
    llmTelemetry.toolResultsReceived = toolResults.map((r) => ({ tool_call_id: r.tool_call_id, keys: r.parsed ? Object.keys(r.parsed) : [] }))

    if (toolResults.length === 0) {
      llmTelemetry.toolCallsIssued.push('memory_search')
      // The copied old library can belong to a different workspace from the
      // disposable test session. Search all workspaces for actual evidence.
      writeSseToolCall(res, model, 'call_search_1', 'memory_search', { kind: 'events', query: searchKeyword, scope: 'all', limit: 6 })
      return
    }
    llmTelemetry.toolResultCount = toolResults.length
    const search = toolResults[0].parsed || {}
    llmTelemetry.searchResult = search
    llmTelemetry.answers = (llmTelemetry.answers || 0) + 1
    writeSseText(res, model, '[E2E测试] 已完成直接引用回答 [M1]。')
    return
  }
  res.writeHead(404)
  res.end()
})

llmServer.unref()
await new Promise((r) => llmServer.listen(0, '127.0.0.1', r))
const llmPort = llmServer.address().port

const webProfileDir = join(dshHome, 'profiles', 'web')
const webProfileModules = join(webProfileDir, 'node_modules')
mkdirSync(webProfileModules, { recursive: true })
symlinkSync(root, join(webProfileModules, 'stratagate-dsh'), process.platform === 'win32' ? 'junction' : 'dir')

writeFileSync(
  join(webProfileDir, 'package.json'),
  JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'stratagate-dsh': `file:${root.replaceAll('\\', '/')}` },
    dsh: {
      profile: {
        patchReload: 'startup',
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'stratagate-dsh'],
      },
    },
  }, null, 2),
)
writeFileSync(join(webProfileDir, 'cordis.yml'), '[]\n')
writeFileSync(
  join(webProfileDir, 'cordis.patch.yml'),
  [
    '- id: ui-settings-account',
    '  name: "@deepseek-ai/dsh-client-ui-settings-account"',
    '  config:',
    '    version: 1',
    '    step: done',
    '    purpose: development',
    '    process: standard',
    '    completion: completed',
    '    usage: detailed',
    '    developerTools: true',
    '- id: stratagate-memory',
    '  name: stratagate-dsh',
    '  config:',
    `    database: ${JSON.stringify(activeDbPath.replaceAll('\\', '/'))}`,
    "    sessionRoot: !!js dshHomePath('sessions')",
    '    namespaceMode: project',
    '    blockTurnSize: 6',
    '    agentMemoryEnabled: true',
    '    dailyNotesInjectionDays: 3',
    '    showShortTermStatus: true',
    '    showSidebarEntry: true',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      e2e-driver:',
    '        displayName: StrataGate E2E Driver',
    '        apiKeyEnv: STRATAGATE_E2E_LLM_KEY',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${llmPort}/v1`,
    '        models:',
    '          - id: stratagate-e2e-driver',
    '            name: StrataGate E2E Driver',
    '            contextWindow: 200000',
    '            maxTokens: 32000',
    '            input: [text]',
    '- id: agent-default-model',
    '  config:',
    '    provider: e2e-driver',
    '    model: stratagate-e2e-driver',
    '',
  ].join('\n'),
)

const dshLogs = []
const desktopRoot = process.env.DSH_DESKTOP_ROOT || 'C:\\DDDDDDDDDDDDDDDDDDDD\\DeepseekHarness'
const desktopExe = process.env.DSH_EXE || join(desktopRoot, 'DeepSeek Harness.exe')
const desktopCli = process.env.DSH_CLI || join(desktopRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
assert.ok(existsSync(desktopExe), 'The installed desktop DSH is required for this test')
const dshChild = spawn(
  desktopExe,
  [
    '--expose-internals', desktopCli,
    '--profile',
    'web',
    '--port',
    '0',
    '--no-open',
  ],
  {
  cwd: root,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    STRATAGATE_E2E_LLM_KEY: 'e2e-local-driver-key',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let browser
let page
let startupTimer
try {
  const launchUrl = await new Promise((resolveReady, rejectReady) => {
    const onChunk = (chunk) => {
      dshLogs.push(chunk.toString())
      const match = dshLogs.join('').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/?\?token=[A-Za-z0-9_-]+/)
      if (match) resolveReady(match[0])
    }
    dshChild.stdout.on('data', onChunk)
    dshChild.stderr.on('data', onChunk)
    dshChild.once('exit', (code) => rejectReady(new Error(`DSH Web exited ${code}\n${dshLogs.join('')}`)))
    startupTimer = setTimeout(() => rejectReady(new Error(`DSH Web startup timed out\n${dshLogs.join('')}`)), 90_000)
  })
  clearTimeout(startupTimer)

  browser = await chromium.launch(resolveBrowserLaunchOptions())
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', colorScheme: 'light' })
  page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (err) => {
    const message = String(err?.message || err)
    pageErrors.push(message)
    dshLogs.push(`[browser:pageerror] ${message}\n`)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') dshLogs.push(`[browser:${msg.type()}] ${msg.text()}\n`)
  })
  page.on('response', (response) => {
    if (!new URL(response.url()).pathname.endsWith('/turn-citations')) return
    void response.json().then((body) => {
      const turns = Array.isArray(body?.turns) ? body.turns : []
      dshLogs.push(`[browser:turn-citations] HTTP ${response.status()} turns=${turns.length} adopted=${turns.reduce((sum, turn) => sum + (turn.adoptedCites?.length || 0), 0)}\n`)
    }).catch(() => { dshLogs.push(`[browser:turn-citations] HTTP ${response.status()} (unreadable response)\n`) })
  })

  await page.goto(launchUrl, { waitUntil: 'domcontentloaded' })
  const clickIfShown = async (locator, timeout = 2500) => {
    try { await locator.waitFor({ state: 'visible', timeout }); await locator.click() } catch {}
  }
  await clickIfShown(page.getByRole('button', { name: '继续', exact: true }))
  await clickIfShown(page.getByRole('button', { name: '稍后配置' }))

  const wsCreated = await page.evaluate(async (path) => {
    const rpcId = crypto.randomUUID()
    const r = await fetch('/api/workspace/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: 'workspace/create', payload: { args: { request: { path } } } }),
    })
    return await r.json()
  }, workspacePath)
  assert.equal(wsCreated?.result?.ok, true, `workspace/create failed: ${JSON.stringify(wsCreated)}`)

  // The host can display onboarding after the workspace RPC, not only at page load.
  await clickIfShown(page.getByRole('button', { name: '继续', exact: true }), 5000)
  await clickIfShown(page.getByRole('button', { name: '稍后配置' }), 5000)
  const chooseWsBtn = page.getByRole('button', { name: /选择工作区|Choose workspace/ }).first()
  await chooseWsBtn.waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForTimeout(500)
  // The displayed label alone may be a default; explicitly select the
  // workspace so the first created session belongs to the seeded namespace.
  await chooseWsBtn.click()
  await page.waitForTimeout(500)
  const menuChoice = page.locator('button').filter({ hasText: new RegExp(`^\\s*${workspaceTitle}\\s*$`) }).first()
  await menuChoice.waitFor({ state: 'visible', timeout: 10_000 })
  await menuChoice.click()

  const editor = page.locator('[data-composer-card] [contenteditable="true"]').first()
  await editor.waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  const userPrompt = `[E2E测试] 检索关于 ${searchKeyword} 的历史事件，引用相关记忆并回答。`
  await page.keyboard.insertText(userPrompt)
  const sendBtn = page.getByRole('button', { name: /发送消息|Send message/ }).first()
  await sendBtn.waitFor({ state: 'visible', timeout: 10_000 })
  await sendBtn.click()
  const answer = page.getByText('已完成直接引用回答').first()
  try {
    await answer.waitFor({ state: 'visible', timeout: 10_000 })
  } catch {
    // Some host versions create the session in the sidebar without navigating
    // away from the new-chat screen after the first send.
    const createdSession = page.getByText(`[E2E测试] 长期记忆引用演进 #${cumulativeRunNumber}`, { exact: false }).last()
    await createdSession.waitFor({ state: 'visible', timeout: 15_000 })
    await createdSession.click()
    await answer.waitFor({ state: 'visible', timeout: 45_000 })
  }
  assert.deepEqual(llmTelemetry.toolCallsIssued, ['memory_search'])
  assert.equal(llmTelemetry.toolResultCount, 1, 'Expected exactly one search result')
  assert.equal(llmTelemetry.answers, 1, 'The answer must not be blocked and retried')
  assert.ok(/"cite"\s*:\s*"\[M1\]"/.test(JSON.stringify(llmTelemetry.searchResult)), 'The model answer must cite evidence actually returned by memory_search')
  assert.ok(!llmTelemetry.declaredToolNames.includes('memory_evidence'))
  const citationBar = page.locator('[data-testid="stratagate-answer-citations"]')
  await citationBar.waitFor({ state: 'visible', timeout: 45_000 })
  assert.match(await citationBar.innerText(), /参考记忆 · 1/)
  const citationToggle = citationBar.locator('.sg-ref-toggle')
  assert.equal(await citationToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await citationBar.locator('.sg-ref-list').count(), 1)
  await citationToggle.click()
  assert.equal(await citationToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await citationBar.locator('.sg-ref-list, .sg-ref-more').count(), 0)
  await citationToggle.click()
  assert.equal(await citationToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await citationBar.locator('.sg-ref-list').count(), 1)
  assert.equal(await citationBar.locator('.sg-ref-item').count(), 1)
  assert.equal((await citationBar.locator('.sg-ref-num').innerText()).trim(), '[1]')
  assert.equal(await citationBar.locator('.sg-ref-title').evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), true, 'Reference title must remain readable')
  const toggle = citationBar.locator('.sg-ref-more-toggle')
  assert.match(await toggle.innerText(), /查看检索过程/)
  assert.equal(await citationBar.locator('.sg-ref-list + .sg-ref-more').count(), 1)
  await toggle.click()
  const panel = citationBar.locator('.sg-retrieved-panel')
  await panel.waitFor({ state: 'visible', timeout: 10_000 })
  assert.equal(await citationBar.locator('.sg-ref-more-toggle + .sg-retrieved-panel').count(), 1)
  assert.match(await panel.innerText(), /本轮参考记忆/)
  assert.match(await panel.innerText(), /主动检索/)
  assert.match(await panel.innerText(), /仅回答引用的记忆会强化/)
  const chatScreenshot = join(outputDir, '01-dsh-chat-answer-citations.png')
  await page.screenshot({ path: chatScreenshot, fullPage: true })
  const inlineCitation = page.locator('.sg-inline-cite').first()
  await inlineCitation.waitFor({ state: 'visible', timeout: 10_000 })
  assert.equal((await inlineCitation.innerText()).trim(), '[1]')
  await inlineCitation.click()
  const dialog = page.locator('.sg-citation-dialog')
  await dialog.waitFor({ state: 'visible', timeout: 10_000 })
  assert.match(await dialog.innerText(), /引用 \[1\]/)
  assert.match(await dialog.innerText(), /回答已引用/)
  const dialogScreenshot = join(outputDir, '02-dsh-chat-citation-dialog.png')
  await page.screenshot({ path: dialogScreenshot, fullPage: true })
  await page.keyboard.press('Escape')
  await citationBar.locator('.sg-ref-item').first().click()
  await dialog.waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await citationBar.waitFor({ state: 'visible', timeout: 45_000 })
  assert.match(await citationBar.innerText(), /参考记忆 · 1/)
  assert.equal((await citationBar.locator('.sg-ref-num').innerText()).trim(), '[1]')
  await inlineCitation.waitFor({ state: 'visible', timeout: 45_000 })
  assert.equal((await inlineCitation.innerText()).trim(), '[1]')
  const report = { dbMode, host: desktopExe, toolCalls: llmTelemetry.toolCallsIssued, answers: llmTelemetry.answers, restoredAfterReload: true, screenshots: [chatScreenshot, dialogScreenshot] }
  writeFileSync(join(outputDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(outputDir, 'failure.png'), fullPage: true }).catch(() => {})
    const state = await page.evaluate(() => ({ tails: document.querySelectorAll('.sg-turn-tail').length, shortTerm: document.querySelectorAll('.sg-stm').length, citationStyles: document.querySelectorAll('style[data-stratagate-citations]').length })).catch(() => null)
    dshLogs.push(`[browser:failure-state] ${JSON.stringify(state)}\n`)
  }
  writeFileSync(join(outputDir, 'failure.log'), dshLogs.join('').replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1[redacted]'))
  throw error
} finally {
  clearTimeout(startupTimer)
  if (browser) await browser.close().catch(() => {})
  llmServer.closeAllConnections()
  llmServer.close()
  if (dshChild.exitCode === null && dshChild.signalCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(dshChild.pid), '/T', '/F'], { stdio: 'ignore' })
    else dshChild.kill()
    await Promise.race([once(dshChild, 'exit'), new Promise((r) => setTimeout(r, 4000))])
  }
  dshChild.stdout?.destroy()
  dshChild.stderr?.destroy()
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch {}
}
