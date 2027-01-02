import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildWorkerPrompt,
  collectVersionQueue,
  detachWorktreeDepLinks,
  formatThreadTitle,
  formatVersionQueueLines,
  parseArgs,
  resolveChoreFlag,
  safeRemoveWorktree,
} from '../scripts/worktree-slots.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/worktree-slots.mjs', import.meta.url))

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function writePkg(dir, version, lockVersion = version) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'stratagate-dsh', version }, null, 2) + '\n', 'utf8')
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'stratagate-dsh', version, lockfileVersion: 3, packages: { '': { version: lockVersion } } }, null, 2) + '\n',
    'utf8',
  )
}

function setupMockRepo() {
  const root = mkdtempSync(join(tmpdir(), 'worktree-slots-test-'))
  runGit(['init', '-b', 'main'], root)
  runGit(['config', 'user.email', 'test@example.com'], root)
  runGit(['config', 'user.name', 'Test User'], root)

  writePkg(root, '0.3.60')
  runGit(['add', 'package.json', 'package-lock.json'], root)
  runGit(['commit', '-m', 'chore: release 0.3.60'], root)
  runGit(['tag', 'stratagate-dsh-v0.3.60'], root)

  writePkg(root, '0.3.61')
  runGit(['add', 'package.json', 'package-lock.json'], root)
  runGit(['commit', '-m', 'fix: queued PR 0.3.61'], root)

  writePkg(root, '0.3.62')
  runGit(['add', 'package.json', 'package-lock.json'], root)
  runGit(['commit', '-m', 'docs: queued PR 0.3.62'], root)
  return root
}

test('formatThreadTitle and flag parsing support --chore / --non-business and --frontend', () => {
  const parsedChore = parseArgs(['create', '--slug', 'docs', '--chore', '--title', '更新规范'])
  assert.equal(parsedChore.command, 'create')
  assert.equal(resolveChoreFlag(parsedChore.flags), true)

  const parsedAlias = parseArgs(['claim', '--non-business', '--frontend'])
  assert.equal(resolveChoreFlag(parsedAlias.flags), true)
  assert.equal(parsedAlias.flags.frontend, 'true')

  const parsedFalse = parseArgs(['claim', '--chore', 'false'])
  assert.equal(resolveChoreFlag(parsedFalse.flags), false)

  assert.equal(formatThreadTitle(1, '修脚本'), '【1号】修脚本')
  assert.equal(formatThreadTitle(1, '修脚本', { chore: true }), '【1号🔧】修脚本')
  assert.equal(formatThreadTitle(2, '改样式', { frontend: true }), '【2号🎨】改样式')
  assert.equal(formatThreadTitle(3, '改构建面板', { frontend: true, chore: true }), '【3号🎨🔧】改构建面板')
  assert.equal(formatThreadTitle(1, '修脚本', { chore: true, releaseStage: '待发版', versionTag: '63' }), '【待发版63🔧】修脚本')
  assert.equal(formatThreadTitle(1, '修脚本', { chore: true, releaseStage: '已发版', versionTag: '63' }), '【已发版63🔧】修脚本')
})

test('collectVersionQueue lists queued versions, next available version, and non-blocking collision warnings', async () => {
  const repoRoot = setupMockRepo()
  try {
    const slot1Path = join(repoRoot, '.worktrees', 'slot-1-one')
    const slot2Path = join(repoRoot, '.worktrees', 'slot-2-two')
    mkdirSync(join(repoRoot, '.worktrees'), { recursive: true })
    runGit(['worktree', 'add', '-b', 'codex/one', slot1Path, 'main'], repoRoot)
    runGit(['worktree', 'add', '-b', 'codex/two', slot2Path, 'main'], repoRoot)
    writePkg(slot2Path, '0.3.62', '0.3.61')

    const registry = {
      slots: [
        { slot: 1, title: '非业务脚本', branch: 'codex/one', path: slot1Path, frontend: false, chore: true },
        { slot: 2, title: '前端修改', branch: 'codex/two', path: slot2Path, frontend: true, chore: false },
      ],
    }

    const queueInfo = await collectVersionQueue({
      targetPath: slot1Path,
      repoRoot,
      registry,
      checkRemote: true,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ latest: '0.3.60' }),
      }),
    })

    assert.equal(queueInfo.latestTag, 'stratagate-dsh-v0.3.60')
    assert.equal(queueInfo.npmLatest, '0.3.60')
    assert.equal(queueInfo.mainVersion, '0.3.62')
    assert.deepEqual(queueInfo.queuedVersions, ['0.3.61', '0.3.62'])
    assert.equal(queueInfo.nextVersion, '0.3.63')
    assert.ok(queueInfo.warnings.some((w) => w.includes('与 main（0.3.62）重复') || w.includes('与 origin/main（0.3.62）重复')))
    assert.ok(queueInfo.warnings.some((w) => w.includes('【2 号工位】') && w.includes('重复')))

    writePkg(slot1Path, '0.3.63')
    writePkg(slot2Path, '0.3.63')
    const collidedQueue = await collectVersionQueue({
      targetPath: slot1Path,
      repoRoot,
      registry,
      checkRemote: true,
      fetchImpl: async () => {
        throw new Error('offline should not throw')
      },
    })
    assert.equal(collidedQueue.npmLatest, null)
    assert.equal(collidedQueue.nextVersion, '0.3.64')
    assert.ok(collidedQueue.warnings.some((w) => w.includes('0.3.63') && w.includes('【2 号工位】')))

    const detailedLines = formatVersionQueueLines(collidedQueue, { detailed: true }).join('\n')
    assert.match(detailedLines, /待发版队列：0\.3\.61、0\.3\.62/)
    assert.match(detailedLines, /【1 号工位🔧】0\.3\.63/)
    assert.match(detailedLines, /【2 号工位🎨】0\.3\.63/)
    assert.match(detailedLines, /下一可用递增版本：0\.3\.64/)
    assert.match(detailedLines, /⚠️ 非阻塞提醒/)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('buildWorkerPrompt includes queue guidance and respects --chore vs --frontend requirements', () => {
  const queueInfo = {
    latestTag: 'stratagate-dsh-v0.3.60',
    mainRef: 'origin/main',
    mainVersion: '0.3.62',
    queuedVersions: ['0.3.61', '0.3.62'],
    activeSlotVersions: [{ slot: 2, version: '0.3.63' }],
    nextVersion: '0.3.64',
    warnings: ['⚠️ 非阻塞提醒：当前工作树版本 0.3.62 与 origin/main（0.3.62）重复'],
  }

  const chorePrompt = buildWorkerPrompt(
    {
      slot: 1,
      title: '补充排队提醒',
      frontend: false,
      chore: true,
      branch: 'codex/queue',
      path: 'C:/repo/.worktrees/slot-1-queue',
    },
    '更新脚本与文档',
    queueInfo,
  )
  assert.match(chorePrompt, /非业务代码任务 🔧/)
  assert.match(chorePrompt, /一个 PR 一个独立版本/)
  assert.match(chorePrompt, /0\.3\.61、0\.3\.62、0\.3\.63/)
  assert.match(chorePrompt, /0\.3\.64/)
  assert.match(chorePrompt, /【待发版<版本号>🔧】补充排队提醒/)
  assert.doesNotMatch(chorePrompt, /对比截图/)
  assert.doesNotMatch(chorePrompt, /真实非空旧库影子副本|E2E 回归测试|极小低风险改动/)

  const businessPrompt = buildWorkerPrompt({ slot: 3, title: '修复核心逻辑', frontend: false, chore: false, branch: 'codex/core', path: 'C:/repo/core' }, '', queueInfo)
  const required = [/按风险分层验证/, /\.tgz/, /真实非空旧库影子副本/, /SHA-256/, /提示词措辞/, /极小低风险改动/, /低风险依据/, /实操场景/, /真实影子库观测结果/, /未覆盖边界/, /E2E 回归测试/]
  for (const pattern of required) assert.match(businessPrompt, pattern)
  assert.doesNotMatch(businessPrompt, /对比截图/)

  const frontendPrompt = buildWorkerPrompt(
    {
      slot: 2,
      title: '调整按钮样式',
      frontend: true,
      chore: false,
      branch: 'codex/ui',
      path: 'C:/repo/.worktrees/slot-2-ui',
    },
    '',
    queueInfo,
  )
  assert.match(frontendPrompt, /前端任务 🎨/)
  for (const pattern of required) assert.match(frontendPrompt, pattern)
  assert.match(frontendPrompt, /对比截图/)
  assert.match(frontendPrompt, /【待发版<版本号>🎨】调整按钮样式/)
  const frontendChorePrompt = buildWorkerPrompt({ slot: 4, title: '界面脚手架', frontend: true, chore: true, branch: 'codex/ui-chore', path: 'C:/repo/ui-chore' }, '', queueInfo)
  for (const pattern of [...required, /对比截图/]) assert.match(frontendChorePrompt, pattern)
})

test('CLI create, claim, bind, queue, status, and release persist chore and exit 0 on warnings', () => {
  const repoRoot = setupMockRepo()
  try {
    const createdRaw = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'create',
        '--slug',
        'chore-task',
        '--title',
        '脚本与文档',
        '--base',
        'main',
        '--chore',
        '--offline',
        '--json',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const created = JSON.parse(createdRaw)
    assert.equal(created.slot, 1)
    assert.equal(created.chore, true)
    assert.equal(created.frontend, false)
    assert.equal(created.threadTitle, '【1号🔧】脚本与文档')
    assert.equal(created.queue.nextVersion, '0.3.63')
    assert.ok(created.queue.warnings.length > 0)

    const queueRaw = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'queue', '--path', created.path, '--offline'],
      { cwd: created.path, encoding: 'utf8' },
    )
    assert.match(queueRaw, /下一可用递增版本：0\.3\.63/)
    assert.match(queueRaw, /⚠️ 非阻塞提醒/)

    execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'bind', '--slot', '1', '--thread-id', 'thread-123', '--state', '本地测试通过', '--offline'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const registry = JSON.parse(readFileSync(resolve(repoRoot, '.worktrees', 'worktree-slots.json'), 'utf8'))
    assert.equal(registry.slots[0].chore, true)
    assert.equal(registry.slots[0].threadId, 'thread-123')

    const statusOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'status', '--path', created.path, '--offline'],
      { cwd: created.path, encoding: 'utf8' },
    )
    assert.match(statusOut, /【1 号工位🔧 · 当前】/)
    assert.match(statusOut, /版本排队提醒：/)

    const releaseOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'release', '1', '--offline'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    assert.match(releaseOut, /剩余并行工位 0 个/)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('buildWorkerPrompt includes safe junction release guidance', () => {
  const prompt = buildWorkerPrompt({
    slot: 3,
    title: '安全清理工作树',
    frontend: false,
    chore: true,
    branch: 'codex/safe-clean',
    path: 'C:/repo/.worktrees/slot-3-safe-clean',
  })
  assert.match(prompt, /release 3 --remove/)
  assert.match(prompt, /junction/)
})

test('release detaches external node_modules junctions so git worktree remove --force preserves main node_modules', () => {
  const repoRoot = setupMockRepo()
  try {
    const mainNm = join(repoRoot, 'node_modules')
    const mainSentinel = join(mainNm, 'sentinel-pkg', 'index.js')
    mkdirSync(join(mainNm, 'sentinel-pkg'), { recursive: true })
    writeFileSync(mainSentinel, 'export const ok = "main-sentinel";\n', 'utf8')

    const fixtureNm = join(repoRoot, 'release-candidates', 'first-login-browser-fixture', 'node_modules')
    const fixtureSentinel = join(fixtureNm, 'fixture-pkg', 'index.js')
    mkdirSync(join(fixtureNm, 'fixture-pkg'), { recursive: true })
    writeFileSync(fixtureSentinel, 'export const ok = "fixture-sentinel";\n', 'utf8')

    const createdRaw = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'create',
        '--slug',
        'junction-safety',
        '--title',
        'junction safety',
        '--base',
        'main',
        '--chore',
        '--offline',
        '--json',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const created = JSON.parse(createdRaw)
    const wtRootNm = join(created.path, 'node_modules')
    const wtFixtureNm = join(created.path, 'release-candidates', 'first-login-browser-fixture', 'node_modules')
    assert.equal(lstatSync(wtRootNm).isSymbolicLink(), true)
    assert.equal(lstatSync(wtFixtureNm).isSymbolicLink(), true)

    const pkgNm = join(created.path, 'packages', 'core', 'node_modules')
    mkdirSync(join(created.path, 'packages', 'core'), { recursive: true })
    symlinkSync(mainNm, pkgNm, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(lstatSync(pkgNm).isSymbolicLink(), true)

    const releaseOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'release', String(created.slot), '--offline'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    assert.match(releaseOut, /已安全拆除 3 个外部依赖联接/)
    assert.equal(existsSync(wtRootNm), false)
    assert.equal(existsSync(wtFixtureNm), false)
    assert.equal(existsSync(pkgNm), false)
    assert.equal(readFileSync(mainSentinel, 'utf8'), 'export const ok = "main-sentinel";\n')
    assert.equal(readFileSync(fixtureSentinel, 'utf8'), 'export const ok = "fixture-sentinel";\n')

    runGit(['worktree', 'remove', '--force', created.path], repoRoot)
    assert.equal(existsSync(created.path), false)
    assert.equal(readFileSync(mainSentinel, 'utf8'), 'export const ok = "main-sentinel";\n')
    assert.equal(readFileSync(fixtureSentinel, 'utf8'), 'export const ok = "fixture-sentinel";\n')
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('detachWorktreeDepLinks preserves real dirs and internal symlinks while detaching dangling external junctions', () => {
  const root = mkdtempSync(join(tmpdir(), 'worktree-detach-edge-'))
  try {
    const repoRoot = join(root, 'repo')
    const worktreePath = join(repoRoot, '.worktrees', 'slot-1-edge')
    mkdirSync(join(repoRoot, 'node_modules', 'main-pkg'), { recursive: true })
    writeFileSync(join(repoRoot, 'node_modules', 'main-pkg', 'file.txt'), 'main-intact', 'utf8')

    // Worktree with a real (non-symlink) node_modules directory
    mkdirSync(join(worktreePath, 'node_modules', 'local-pkg'), { recursive: true })
    writeFileSync(join(worktreePath, 'node_modules', 'local-pkg', 'index.js'), 'local-real-dir', 'utf8')

    // Internal symlink pointing inside worktree
    mkdirSync(join(worktreePath, '.local-deps', 'inner'), { recursive: true })
    mkdirSync(join(worktreePath, 'packages', 'inner'), { recursive: true })
    const internalLink = join(worktreePath, 'packages', 'inner', 'node_modules')
    symlinkSync(join(worktreePath, '.local-deps'), internalLink, process.platform === 'win32' ? 'junction' : 'dir')

    // Dangling external junction pointing outside worktree
    const goneTarget = join(root, 'gone-outside-deps')
    mkdirSync(goneTarget, { recursive: true })
    mkdirSync(join(worktreePath, 'packages', 'dangling'), { recursive: true })
    const danglingLink = join(worktreePath, 'packages', 'dangling', 'node_modules')
    symlinkSync(goneTarget, danglingLink, process.platform === 'win32' ? 'junction' : 'dir')
    rmSync(goneTarget, { recursive: true, force: true })

    // Never detach repoRoot itself
    assert.deepEqual(detachWorktreeDepLinks(repoRoot, { repoRoot }), [])
    assert.equal(readFileSync(join(repoRoot, 'node_modules', 'main-pkg', 'file.txt'), 'utf8'), 'main-intact')
    assert.throws(() => safeRemoveWorktree(repoRoot, repoRoot), /拒绝删除主仓库目录/)

    const detached = detachWorktreeDepLinks(worktreePath, { repoRoot })
    assert.deepEqual(detached, [danglingLink])
    let danglingExists = false
    try {
      lstatSync(danglingLink)
      danglingExists = true
    } catch {
      danglingExists = false
    }
    assert.equal(danglingExists, false)
    assert.equal(lstatSync(internalLink).isSymbolicLink(), true)
    assert.equal(readFileSync(join(worktreePath, 'node_modules', 'local-pkg', 'index.js'), 'utf8'), 'local-real-dir')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI release --remove safely removes worktree in one step while keeping main node_modules intact', () => {
  const repoRoot = setupMockRepo()
  try {
    const mainNm = join(repoRoot, 'node_modules')
    const mainSentinel = join(mainNm, 'core-dep', 'data.txt')
    mkdirSync(join(mainNm, 'core-dep'), { recursive: true })
    writeFileSync(mainSentinel, 'must-survive', 'utf8')

    const createdRaw = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'create',
        '--slug',
        'one-step-remove',
        '--title',
        'one step remove',
        '--base',
        'main',
        '--chore',
        '--offline',
        '--json',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    const created = JSON.parse(createdRaw)
    assert.equal(lstatSync(join(created.path, 'node_modules')).isSymbolicLink(), true)

    const releaseOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'release', String(created.slot), '--remove', '--force', '--offline'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    assert.match(releaseOut, /已安全拆除 1 个外部依赖联接，已移除 1 个工作树/)
    assert.match(releaseOut, /剩余并行工位 0 个/)
    assert.equal(existsSync(created.path), false)
    assert.equal(readFileSync(mainSentinel, 'utf8'), 'must-survive')
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})
