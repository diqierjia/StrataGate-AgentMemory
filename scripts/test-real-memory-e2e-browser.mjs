import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { checkClient } from './check-client.mjs'

const root = resolve('.')
const outputDir = resolve(process.env.STRATAGATE_REAL_E2E_OUTPUT || '.artifacts/real-memory-e2e')
mkdirSync(outputDir, { recursive: true })

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function resolveBrowserLaunchOptions() {
  if (process.env.STRATAGATE_BROWSER_CHROME && existsSync(process.env.STRATAGATE_BROWSER_CHROME)) {
    return { executablePath: process.env.STRATAGATE_BROWSER_CHROME, headless: true }
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { executablePath: candidate, headless: true }
  }
  return { headless: true }
}

checkClient(root)

const defaultRealDb = join(homedir(), '.dsh', 'stratagate', 'memory.db')
const requestedRealDb = process.env.STRATAGATE_REAL_DB ? resolve(process.env.STRATAGATE_REAL_DB) : defaultRealDb
const hasRealDb = existsSync(requestedRealDb)
const realDbBeforeHash = hasRealDb ? fileSha256(requestedRealDb) : null
const realDbBeforeMtime = hasRealDb ? statSync(requestedRealDb).mtimeMs : null

const shadowDir = mkdtempSync(join(tmpdir(), 'stratagate-real-memory-shadow-'))
const shadowDb = join(shadowDir, 'memory.db')
const shadowDailyDir = join(shadowDir, 'daily')

if (hasRealDb) {
  for (const suffix of ['', '-wal', '-shm']) {
    const src = requestedRealDb + suffix
    if (existsSync(src)) cpSync(src, shadowDb + suffix)
  }
  const realDailyDir = join(dirname(requestedRealDb), 'daily')
  if (existsSync(realDailyDir)) {
    cpSync(realDailyDir, shadowDailyDir, { recursive: true })
  }
}

const runtimeBundlePath = join(outputDir, 'runtime-bundle.mjs')
await build({
  stdin: {
    resolveDir: root,
    contents: `
      export { StrataGateRuntime } from './src/runtime.ts'
      export { resolveConfig } from './src/config.ts'
      export { handleAdminRequest } from './src/web.ts'
      export { StrataGate } from './packages/core/src/index.ts'
    `,
  },
  outfile: runtimeBundlePath,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  alias: {
    '@diqier/stratagate/sqlite': join(root, 'packages/core/src/sqlite.ts'),
    '@diqier/stratagate': join(root, 'packages/core/src/index.ts'),
  },
})

const { StrataGateRuntime, resolveConfig, handleAdminRequest, StrataGate } = await import(pathToFileURL(runtimeBundlePath).href)

if (!hasRealDb) {
  const seeded = await StrataGate.open({ database: shadowDb, namespace: 'e2e:seeded:project', blockTurnSize: 2 })
  await seeded.appendTurn({ user: '测试端到端界面渲染与布局检查', assistant: '已记录真实影子数据库回退样本', threadId: 'seed-thread-1' })
  await seeded.appendTurn({ user: '验证多页面切换与长文本折行', assistant: '确保窄屏与宽屏均无横向溢出', threadId: 'seed-thread-1' })
  await seeded.close()
}

const dbInspect = new DatabaseSync(shadowDb)
const hasUnifiedItems = Boolean(dbInspect.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'").get())
const eventCountQuery = hasUnifiedItems
  ? "SELECT COUNT(*) FROM memory_items e WHERE e.namespace = s.namespace AND e.kind = 'fact' AND e.legacy_pool = 'events'"
  : 'SELECT COUNT(*) FROM events e WHERE e.namespace = s.namespace'
const spaceRows = dbInspect.prepare(`
  SELECT s.namespace,
         (${eventCountQuery}) AS eventCount,
         (SELECT COUNT(*) FROM blocks b WHERE b.namespace = s.namespace) AS blockCount,
         (SELECT COUNT(*) FROM elements el WHERE el.namespace = s.namespace) AS elementCount
  FROM memory_spaces s
  ORDER BY (eventCount * 3 + blockCount * 2 + elementCount) DESC
`).all()
dbInspect.close()

const primaryNamespace = spaceRows[0]?.namespace || 'global'
const config = resolveConfig({
  database: shadowDb,
  dailyNotesTimeZone: 'Asia/Shanghai',
  namespaceMode: 'project',
})
const models = { isReady: () => false, onAdaptersUpdated: () => () => {} }
const runtime = new StrataGateRuntime(config, models, () => {}, async () => {}, () => undefined)

const reactRoot = resolve(process.env.STRATAGATE_TEST_REACT_ROOT || 'release-candidates/first-login-browser-fixture/node_modules')
const clientSource = readFileSync(join(root, 'src', 'client.js'), 'utf8')
const instrumentedClient = clientSource.replace(
  "exports.name = 'stratagate-dsh'",
  "exports.__browserTest = { MemoryPage }; exports.name = 'stratagate-dsh'",
)

const appBundle = await build({
  stdin: {
    resolveDir: root,
    contents: `
      import React from ${JSON.stringify(join(reactRoot, 'react/index.js'))};
      import { createRoot } from ${JSON.stringify(join(reactRoot, 'react-dom/client.js'))};
      let definition;
      window.__ModuleLoader__ = { load(value) { definition = value; } };
      ${instrumentedClient}
      const plugin = definition.factory(name => {
        if (name !== 'react') throw new Error('Unexpected require: ' + name);
        return React;
      });
      const workspaces = { items: [] };
      const sessions = { byId: {} };
      createRoot(document.getElementById('root')).render(
        React.createElement(plugin.__browserTest.MemoryPage, {
          useWorkspaces: selector => selector(workspaces),
          useSessions: selector => selector(sessions),
          usePluginSettings: selector => selector({ value: { memoryModel: { mode: 'auto' } }, writable: true }),
          setDailyInjectionDays: async () => true,
        })
      );
    `,
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  define: { 'process.env.NODE_ENV': '"development"' },
})

const themes = {
  light: '--dsw-alias-bg-layer-2:#fff;--dsw-specific-input-major:#fff;--dsw-alias-interactive-bg-hover-solid:#f1f3f5;--dsw-alias-label-primary:#0f1115;--dsw-alias-label-secondary:#61666b;--dsw-alias-border-l2:rgba(0,0,0,.1);--dsw-alias-state-business-primary:#4176e6;--dsw-alias-state-business-tertiary:#e8effd;--dsw-alias-state-success-primary:#1f9d55;--dsw-alias-state-success-tertiary:#e6f7ed;',
  dark: '--dsw-alias-bg-layer-2:#1f2023;--dsw-specific-input-major:#26282c;--dsw-alias-interactive-bg-hover-solid:#2d3035;--dsw-alias-label-primary:#eceef1;--dsw-alias-label-secondary:#9a9fa6;--dsw-alias-border-l2:rgba(255,255,255,.09);--dsw-alias-state-business-primary:#5b8def;--dsw-alias-state-business-tertiary:rgba(91,141,239,.14);--dsw-alias-state-success-primary:#3ccf7a;--dsw-alias-state-success-tertiary:rgba(60,207,122,.13);',
}

const apiRequests = []
const pageErrors = []
const screenshots = []

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/') {
    const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light'
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><meta charset="utf-8"><style>html,body{margin:0}html{${themes[theme]}}#root{width:100%;min-width:0}body{background:var(--dsw-alias-bg-layer-2)}</style><div id="root"></div><script src="/app.js"></script>`)
    return
  }
  if (url.pathname === '/app.js') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.end(appBundle.outputFiles[0].text)
    return
  }
  if (url.pathname === '/favicon.ico') {
    res.statusCode = 204
    res.end()
    return
  }
  await handleAdminRequest(runtime, req, {
    get statusCode() { return res.statusCode },
    set statusCode(val) { res.statusCode = val },
    setHeader: (k, v) => res.setHeader(k, v),
    end: (body) => {
      apiRequests.push({ path: url.pathname, status: res.statusCode })
      res.end(body)
    },
  })
})

await new Promise((done) => server.listen(0, '127.0.0.1', done))
const port = server.address().port
const browser = await chromium.launch(resolveBrowserLaunchOptions())

try {
  const context = await browser.newContext({ viewport: { width: 960, height: 900 }, colorScheme: 'light' })
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)))

  await page.goto(`http://127.0.0.1:${port}/?theme=light`)
  await page.locator('.sg-tabs button').first().waitFor({ timeout: 15000 })

  const tabLabels = await page.locator('.sg-tabs button').allTextContents()
  assert.deepEqual(tabLabels, ['总览', '常驻画像', '会话记忆', '短期记忆', '长期记忆', '更多'])

  const workspaceSelect = page.getByRole('combobox', { name: '当前工作区' })
  if (await workspaceSelect.count() > 0 && primaryNamespace) {
    const options = await workspaceSelect.locator('option').evaluateAll((els) => els.map((e) => e.value))
    if (options.includes(primaryNamespace)) {
      await workspaceSelect.selectOption(primaryNamespace)
    }
  }

  async function inspectAndCapture(stepName, tabText) {
    if (tabText) {
      await page.locator('.sg-tabs button').filter({ hasText: new RegExp(`^${tabText}$`) }).click()
    }
    await page.waitForTimeout(250)
    const loadingLocator = page.locator('.sg-loading')
    if (await loadingLocator.count() > 0) {
      await loadingLocator.first().waitFor({ state: 'detached', timeout: 10000 }).catch(() => {})
    }
    const screenshotPath = join(outputDir, `${stepName}.png`)
    await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' })
    const layout = await page.evaluate(() => {
      const panel = document.querySelector('.sg-memory')
      if (!panel) return { missingPanel: true }
      return {
        scrollWidth: panel.scrollWidth,
        clientWidth: panel.clientWidth,
        horizontalOverflow: panel.scrollWidth > panel.clientWidth + 1,
        tabsClipped: [...document.querySelectorAll('.sg-tabs button')].some((b) => b.scrollWidth > b.clientWidth + 1),
      }
    })
    assert.equal(layout.missingPanel, undefined, `Missing .sg-memory on ${stepName}`)
    assert.equal(layout.horizontalOverflow, false, `Horizontal overflow on ${stepName}: ${JSON.stringify(layout)}`)
    assert.equal(layout.tabsClipped, false, `Clipped tabs on ${stepName}: ${JSON.stringify(layout)}`)
    screenshots.push({ stepName, tab: tabText || '总览', screenshotPath, ...layout })
  }

  await inspectAndCapture('01-overview', '总览')
  await inspectAndCapture('02-profile', '常驻画像')
  // Exercise actual profile state transitions against the disposable shadow database.
  let failNextPatch = false
  let failProfileReads = false
  await page.route('**/api/stratagate/profile', async (route) => {
    if (route.request().method() === 'PATCH' && failNextPatch) {
      failNextPatch = false
      return route.fulfill({ status: 504, contentType: 'application/json', body: '{"error":"gateway timeout"}' })
    }
    if (route.request().method() === 'GET' && failProfileReads) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"read failed"}' })
    }
    return route.continue()
  })
  const assertVisibleAndFits = async (locator, label) => {
    await locator.waitFor({ state: 'visible' })
    const geometry = await locator.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return { display: getComputedStyle(el).display, width: box.width, height: box.height, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }
    })
    assert.ok(geometry.display !== 'none' && geometry.width > 0 && geometry.height > 0 && geometry.scrollWidth <= geometry.clientWidth, `${label}: ${JSON.stringify(geometry)}`)
  }
  for (const theme of ['light', 'dark']) for (const width of [960, 360]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`http://127.0.0.1:${port}/?theme=${theme}`)
    await page.getByRole('button', { name: '常驻画像', exact: true }).click()
    const row = page.locator('.sg-profile-row').filter({ hasText: '回复方式' })
    await row.locator('.sg-profile-value').waitFor()
    assert.equal(await row.locator('.sg-profile-summary > .sg-profile-action').evaluate((el) => getComputedStyle(el).display), 'none')
    await row.locator('.sg-profile-value').click()
    await row.locator('textarea').fill(`draft ${theme} ${width}`)
    const current = await (await page.request.get(`http://127.0.0.1:${port}/api/stratagate/profile`)).json()
    const latest = `other ${theme} ${width}`
    const changed = await page.request.patch(`http://127.0.0.1:${port}/api/stratagate/profile`, { data: { field: 'responsePreferences', value: latest, expectedValue: current.responsePreferences, expectedRevision: current._revisions.responsePreferences || 0 } })
    assert.ok(changed.ok(), `concurrent profile update failed: ${changed.status()}`)
    const conflict = row.getByRole('button', { name: '放弃草稿并载入最新内容' })
    await assertVisibleAndFits(conflict, `conflict ${theme} ${width}`)
    assert.equal(await page.locator('.sg-memory').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
    await conflict.click()
    await page.waitForFunction((value) => document.querySelector('#sg-profile-responsePreferences')?.value === value, latest)
    await row.locator('textarea').fill(`unknown ${theme} ${width}`)
    failNextPatch = true
    await row.getByRole('button', { name: '保存', exact: true }).click()
    const check = row.getByRole('button', { name: '检查保存结果' })
    await assertVisibleAndFits(check, `unknown ${theme} ${width}`)
    await check.click()
    await row.getByRole('button', { name: '取消编辑' }).click()
    await row.locator('.sg-profile-value').click()
    await row.locator('textarea').fill(`saved ${theme} ${width}`)
    // The PATCH succeeds; the subsequent automatic GET is deliberately failed.
    failProfileReads = true
    await row.getByRole('button', { name: '保存', exact: true }).click()
    const retry = row.getByRole('button', { name: '重新读取' })
    await assertVisibleAndFits(retry, `saved read error ${theme} ${width}`)
    failProfileReads = false
    const read = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/stratagate/profile' && response.ok())
    await retry.click()
    await read
    assert.equal(await row.locator('textarea').count(), 0, 'retry must not open the row editor')
    assert.equal(await page.locator('.sg-memory').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  }
  await page.unroute('**/api/stratagate/profile')
  await page.setViewportSize({ width: 960, height: 900 })
  await page.goto(`http://127.0.0.1:${port}/?theme=light`)
  await page.locator('.sg-tabs button').first().waitFor()
  await inspectAndCapture('03-session-blocks', '会话记忆')
  await inspectAndCapture('04-daily-notes', '短期记忆')

  const dayTab = page.locator('.sg-day-d').first()
  if (await dayTab.count() > 0) {
    await dayTab.click()
    await inspectAndCapture('04b-daily-note-open', null)
  }

  await inspectAndCapture('05-long-term', '长期记忆')
  const longTermChecks = await (async () => {
    const directorySections = page.getByTestId('md-toc-section-btn')
    if (await directorySections.count() > 0) {
      const count = await directorySections.count()
      assert.ok(count >= 2, `Expected at least 2 directory sections on 05-long-term, got ${count}`)
      const openSection = async (index) => {
        const section = directorySections.nth(index)
        const title = (await section.locator('.sg-md-sec-title').innerText()).trim()
        await section.click()
        const reader = page.locator('.sg-md-reader-title')
        await reader.waitFor({ state: 'visible', timeout: 10000 })
        assert.equal((await reader.innerText()).trim(), title, 'Directory must open the selected section')
      }
      await openSection(0)
      await inspectAndCapture('05c-long-term-section-open', null)
      await page.locator('.sg-md-back-btn').click()
      await directorySections.first().waitFor({ state: 'visible', timeout: 10000 })
      await openSection(1)
      await page.evaluate(() => { document.getElementById('root').style.width = '720px' })
      await inspectAndCapture('05b-long-term-narrow-container', null)
      await page.evaluate(() => { document.getElementById('root').style.width = '100%' })
      await page.locator('.sg-md-back-btn').click()
      await directorySections.first().waitFor({ state: 'visible', timeout: 10000 })
      return { layout: 'directory-md', checkedIndices: [0, 1] }
    }
    const toggles = page.locator('button.sg-topic-section-toggle')
    const toggleCount = await toggles.count()
    assert.ok(toggleCount >= 2, `Expected at least 2 topic sections on 05-long-term, got ${toggleCount}`)
    const titleBuckets = new Map()
    for (let i = 0; i < toggleCount; i += 1) {
      const t = ((await toggles.nth(i).getAttribute('title')) || '').trim()
      if (!t) continue
      const list = titleBuckets.get(t) || []
      list.push(i)
      titleBuckets.set(t, list)
    }
    const sharedIndices = [...titleBuckets.values()].find((arr) => arr.length >= 2) || [0, 1]
    await toggles.nth(sharedIndices[0]).click()
    await page.waitForTimeout(200)
    const checkBookGeometry = async (label) => {
      const geo = await page.evaluate(() => {
        const openBodies = [...document.querySelectorAll('.sg-topic-directory .sg-directory-fold.open > .sg-directory-fold-inner > .sg-topic-section-body')]
        const visibleBodies = openBodies.filter((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().width > 0)
        const chapterRows = [...document.querySelectorAll('.sg-topic-directory .sg-topic-chapter-toggle')]
        const overlaps = []
        for (const body of visibleBodies) {
          const b = body.getBoundingClientRect()
          for (const row of chapterRows) {
            const r = row.getBoundingClientRect()
            if (r.height <= 0 || r.width <= 0) continue
            const xOverlap = Math.min(b.right, r.right) - Math.max(b.left, r.left)
            const yOverlap = Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top)
            if (xOverlap > 2 && yOverlap > 2) {
              overlaps.push({ row: row.textContent?.trim(), xOverlap, yOverlap })
            }
          }
        }
        return { visibleBodyCount: visibleBodies.length, overlaps }
      })
      assert.equal(geo.visibleBodyCount, 1, `${label}: expected exactly 1 visible section body, got ${geo.visibleBodyCount}`)
      assert.deepEqual(geo.overlaps, [], `${label}: section body overlaps chapter TOC: ${JSON.stringify(geo.overlaps)}`)
      return geo
    }
    await checkBookGeometry('desktop-wide-first-section')
    const readerScroll = await (async () => {
      const box = await page.evaluate(() => {
        const body = document.querySelector('.sg-topic-directory .sg-directory-fold.open > .sg-directory-fold-inner > .sg-topic-section-body')
        if (!body) return null
        const rect = body.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height / 2, 120))
        return {
          left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height,
          innerHeight: window.innerHeight,
          scrollHeight: body.scrollHeight, clientHeight: body.clientHeight,
          scrollTopBefore: body.scrollTop,
          hitInsideBody: Boolean(hit && body.contains(hit)),
          hitClass: hit ? hit.className : null,
        }
      })
      assert.ok(box && box.hitInsideBody, `Right reader pane is covered by ${box?.hitClass}`)
      assert.ok(box.bottom <= box.innerHeight + 1, `Right reader pane overflows bottom of viewport: bottom=${box.bottom}, innerHeight=${box.innerHeight}`)
      if (box.scrollHeight > box.clientHeight + 4) {
        await page.mouse.move(box.left + box.width / 2, box.top + Math.min(box.height / 2, 120))
        await page.mouse.wheel(0, 300)
        await page.waitForTimeout(150)
        const after = await page.evaluate(() => {
          const body = document.querySelector('.sg-topic-directory .sg-directory-fold.open > .sg-directory-fold-inner > .sg-topic-section-body')
          return body ? body.scrollTop : 0
        })
        assert.ok(after > box.scrollTopBefore, `Expected mouse wheel to scroll right reader pane, got before=${box.scrollTopBefore}, after=${after}`)
        return { scrollable: true, scrollTopAfter: after }
      }
      return { scrollable: false, scrollTopAfter: 0 }
    })()
    await inspectAndCapture('05c-long-term-section-open', null)
    await toggles.nth(sharedIndices[1]).click()
    await page.waitForTimeout(200)
    await checkBookGeometry('desktop-wide-shared-title-second-section')
    await page.evaluate(() => {
      const rootEl = document.getElementById('root')
      if (rootEl) rootEl.style.width = '720px'
    })
    await page.waitForTimeout(200)
    await checkBookGeometry('desktop-viewport-720px-container')
    await inspectAndCapture('05b-long-term-narrow-container', null)
    await page.evaluate(() => {
      const rootEl = document.getElementById('root')
      if (rootEl) rootEl.style.width = '100%'
    })
    const firstTopicEvent = page.locator('.sg-topic-section > .sg-directory-fold.open .sg-topic-event').first()
    if (await firstTopicEvent.count() > 0) {
      await firstTopicEvent.click()
      await page.locator('.sg-event-page-header').waitFor({ timeout: 10000 })
      await page.locator('.sg-event-dossier').waitFor({ timeout: 10000 })
      await page.waitForTimeout(250)
      const emptyPills = await page.locator('.sg-event-participants .sg-entity-pill').evaluateAll((els) =>
        els.filter((el) => !(el.textContent || '').trim()).map((el) => el.outerHTML))
      assert.deepEqual(emptyPills, [], `Unexpected empty participant pills on 05c-long-term-detail: ${JSON.stringify(emptyPills)}`)
      await inspectAndCapture('05c-long-term-detail', null)
      await page.locator('.sg-back').click()
      await page.locator('.sg-topic-directory').waitFor({ timeout: 10000 })
    }
    const firstSectionToggle = page.locator('button.sg-topic-section-toggle').first()
    if (await firstSectionToggle.count() > 0) {
      if ((await firstSectionToggle.getAttribute('aria-expanded')) !== 'true') {
        await firstSectionToggle.click()
        await page.waitForTimeout(200)
      }
      const topEvent = page.locator('.sg-topic-section > .sg-directory-fold.open .sg-topic-event').first()
      if (await topEvent.count() > 0) {
        await topEvent.click()
        await page.locator('.sg-event-page-header').waitFor({ timeout: 10000 })
        await page.locator('.sg-event-dossier').waitFor({ timeout: 10000 })
        await page.waitForTimeout(250)
        await inspectAndCapture('05d-long-term-detail-npm', null)
        const techTab = page.getByRole('tab', { name: '技术信息', exact: true })
        if (await techTab.count() > 0) {
          await techTab.click()
          await page.locator('.sg-technical-list').waitFor({ timeout: 5000 })
        }
        await page.locator('.sg-back').click()
        await page.locator('.sg-topic-directory').waitFor({ timeout: 10000 })
      }
    }
    return { sharedTitleTested: sharedIndices.length >= 2, checkedIndices: sharedIndices, readerScroll }
  })()
  await inspectAndCapture('06-more', '更多')
  const dreamingEntryBtn = page.locator('button.sg-more-go', { hasText: 'Dreaming 记忆整理' }).first()
  if (await dreamingEntryBtn.count() > 0) {
    await dreamingEntryBtn.click()
    await page.locator('.sg-dreaming-setting').waitFor({ timeout: 10000 })
    await page.waitForTimeout(300)
    await inspectAndCapture('06e-dreaming-settings', null)
    await page.locator('.sg-back').click()
    await page.locator('.sg-more').waitFor({ timeout: 10000 })
  }
  const advancedSettingsBtn = page.locator('button.sg-more-go', { hasText: '高级设置' }).first()
  if (await advancedSettingsBtn.count() > 0) {
    await advancedSettingsBtn.click()
    await page.locator('.sg-settings-shell').waitFor({ timeout: 10000 })
    await page.waitForTimeout(300)
    await inspectAndCapture('06b-advanced-settings', null)
    const diagnosticsTab = page.getByRole('tab', { name: '诊断与数据', exact: true })
    if (await diagnosticsTab.count() > 0) {
      await diagnosticsTab.click()
      await page.waitForTimeout(250)
      await inspectAndCapture('06d-advanced-diagnostics', null)
    }
  }

  await page.setViewportSize({ width: 360, height: 840 })
  await page.goto(`http://127.0.0.1:${port}/?theme=dark`)
  await page.locator('.sg-tabs button').first().waitFor({ timeout: 15000 })
  if (await workspaceSelect.count() > 0 && primaryNamespace) {
    const options = await workspaceSelect.locator('option').evaluateAll((els) => els.map((e) => e.value))
    if (options.includes(primaryNamespace)) {
      await workspaceSelect.selectOption(primaryNamespace)
    }
  }
  await inspectAndCapture('07-overview-dark-narrow', '总览')
  await inspectAndCapture('08-daily-notes-dark-narrow', '短期记忆')
  const darkDayTab = page.locator('.sg-day-d').first()
  if (await darkDayTab.count() > 0) {
    await darkDayTab.click()
    await inspectAndCapture('08b-daily-note-open-dark-narrow', null)
  }
  await inspectAndCapture('09-more-dark-narrow', '更多')
  const darkAdvancedBtn = page.locator('button.sg-more-go', { hasText: '高级设置' }).first()
  if (await darkAdvancedBtn.count() > 0) {
    await darkAdvancedBtn.click()
    await page.locator('.sg-settings-shell').waitFor({ timeout: 10000 })
    await page.waitForTimeout(300)
    await inspectAndCapture('09b-advanced-settings-dark-narrow', null)
  }
  await page.locator('.sg-tabs button', { hasText: '长期记忆' }).click()
  await page.waitForTimeout(250)
  const darkSectionToggle = page.locator('button.sg-topic-section-toggle').first()
  if (await darkSectionToggle.count() > 0) {
    if ((await darkSectionToggle.getAttribute('aria-expanded')) !== 'true') {
      await darkSectionToggle.click()
      await page.waitForTimeout(200)
    }
    const darkEvent = page.locator('.sg-topic-section > .sg-directory-fold.open .sg-topic-event').first()
    if (await darkEvent.count() > 0) {
      await darkEvent.click()
      await page.locator('.sg-event-page-header').waitFor({ timeout: 10000 })
      await page.locator('.sg-event-dossier').waitFor({ timeout: 10000 })
      await page.waitForTimeout(250)
      await inspectAndCapture('10-long-term-detail-dark-narrow', null)
    }
  }

  await context.close()

  assert.deepEqual(pageErrors, [], `Uncaught browser page errors: ${pageErrors.join('; ')}`)
  const serverErrors = apiRequests.filter((r) => r.status >= 500)
  assert.deepEqual(serverErrors, [], `HTTP 500 responses: ${JSON.stringify(serverErrors)}`)
  const migratedDb = new DatabaseSync(shadowDb, { readOnly: true })
  try {
    assert.equal(migratedDb.prepare('PRAGMA user_version').get().user_version, 15)
    const migratedCount = migratedDb.prepare("SELECT COUNT(*) AS count FROM memory_items WHERE namespace = ? AND kind = 'fact' AND legacy_pool = 'events'").get(primaryNamespace).count
    assert.equal(migratedCount, spaceRows[0]?.eventCount ?? 0, 'Migrated fact count must match the source database')
  } finally { migratedDb.close() }

  if (hasRealDb) {
    assert.equal(fileSha256(requestedRealDb), realDbBeforeHash, 'Real memory.db SHA-256 must remain untouched')
    assert.equal(statSync(requestedRealDb).mtimeMs, realDbBeforeMtime, 'Real memory.db mtime must remain untouched')
  }

  const report = {
    sourceMode: hasRealDb ? 'real-dsh-memory-shadow-copy' : 'seeded-fallback',
    sourceDatabase: hasRealDb ? requestedRealDb : 'synthetic-seed',
    realDbUntouchedVerified: hasRealDb,
    primaryNamespace,
    namespaceStats: spaceRows.slice(0, 5),
    screenshotsCount: screenshots.length,
    screenshots,
    longTermChecks,
    apiRequestCount: apiRequests.length,
    pageErrors,
  }
  writeFileSync(join(outputDir, 'e2e-report.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(`[real-memory-e2e] Passed (${report.sourceMode}, namespace="${primaryNamespace}", ${screenshots.length} screenshots saved to ${outputDir})`)
} finally {
  await browser.close()
  await new Promise((done) => server.close(done))
  await runtime.close()
  rmSync(shadowDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
