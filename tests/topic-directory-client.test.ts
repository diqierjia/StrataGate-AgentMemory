import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { memoryTopicSections, memoryTopicSectionNavigation, memoryTopicSectionKey } from '../src/topics.js'

type Element = { type: string | ((props: any) => Element); props: any; children: any[] }
type Rendered = { type: string; props: any; children: Rendered[]; text: string; visible: boolean }

// Runs the actual host components and their state setters. Browser regression
// covers layout/focus/motion; this harness exercises numbering and interactions
// without adding another React or DOM implementation to the plugin.
const memoryStorage = new Map<string, string>()
const localStorage = { getItem: (key: string) => memoryStorage.get(key) ?? null, setItem: (key: string, value: string) => { memoryStorage.set(key, value) }, removeItem: (key: string) => { memoryStorage.delete(key) } }

function clientRenderer(runEffects = false, fetchOverride?: any) {
  const hooks = new Map<string, any[]>()
  const callbacks = new Map<string, { dependencies: any[]; callback: any }>()
  let pendingEffects: Array<() => void> = []
  let current = { path: '', index: 0, callbackIndex: 0 }
  const slot = (initial: () => any) => {
    const index = current.index++
    const slots = hooks.get(current.path) || []
    hooks.set(current.path, slots)
    if (!(index in slots)) slots[index] = initial()
    return { slots, index }
  }
  const React = {
    createContext: () => ({ Provider: 'provider' }),
    createElement: (type: Element['type'], props: any, ...children: any[]): Element => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: (initial: any) => {
      const { slots, index } = slot(() => typeof initial === 'function' ? initial() : initial)
      return [slots[index], (update: any) => { slots[index] = typeof update === 'function' ? update(slots[index]) : update }]
    },
    useRef: (value: any) => { const { slots, index } = slot(() => ({ current: value })); return slots[index] },
    useMemo: (compute: () => any) => compute(),
    useCallback: (callback: any, dependencies: any[]) => {
      const key = current.path + ':callback:' + current.callbackIndex++
      const previous = callbacks.get(key)
      if (previous && previous.dependencies.length === dependencies.length && dependencies.every((value, index) => value === previous.dependencies[index])) return previous.callback
      callbacks.set(key, { dependencies, callback })
      return callback
    },
    useEffect: (effect: () => any, dependencies: any[]) => {
      if (!runEffects) return
      const { slots, index } = slot(() => undefined)
      const previous = slots[index]
      if (!previous || !dependencies || dependencies.some((value, key) => value !== previous.dependencies[key])) {
        const next = { dependencies, cleanup: undefined as any }
        slots[index] = next
        pendingEffects.push(() => { previous?.cleanup?.(); next.cleanup = effect() })
      }
    },
    useLayoutEffect: () => {},
  }
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8').replace(
    "    exports.name = 'stratagate-dsh'",
    "    exports.__topicTest = { DreamingPanel, TopicDirectory, TopicSection, TopicRetryButton, TopicBootstrapNotice, LongTermPage, MemoryPage, directoryScrollAction, topicSections, chapterOrdinal, useTopicEventPages }; exports.name = 'stratagate-dsh'",
  ).replace('      let content = null', '      exports.__topicTest.dashboardLoader = loadDashboard; let content = null')
  let backendDirectory = fixture()
  const fetchMock = vi.fn(fetchOverride || (async (url: string) => {
    const parsed = new URL(url, 'http://localhost')
    const params = parsed.searchParams
    if (parsed.pathname !== '/api/stratagate/topic-events') throw new Error('Unexpected read: ' + parsed.pathname)
    if (params.get('expectedRevision') !== backendDirectory.revision) return { ok: false, status: 409, json: async () => ({ code: 'directory-changed', error: 'Directory changed' }) }
    const topicId = params.get('topicId')
    const sectionKey = params.get('sectionKey') || ''
    const allEvents = eventFixture()
    const assigned = new Set(backendDirectory.topics.flatMap((topic) => topic.sourceEventIds))
    const pending = allEvents.filter(({ id }) => !assigned.has(id)).slice(0, backendDirectory.pending.total)
    let ids: string[] = []
    if (topicId === 'pending') {
      ids = pending.map(({ id }) => id)
      if (sectionKey.startsWith('failure:')) ids = backendDirectory.bootstrap.failures.find((job: any) => job.jobId === sectionKey.slice(8))?.eventIds || []
    } else {
      const topic = backendDirectory.topics.find((topic) => topic.id === topicId)!
      if (!sectionKey) ids = topic.sourceEventIds
      else if (sectionKey === 'uncovered') {
        const assigned = new Set(memoryTopicSections({ ...topic, sections: topic.memberships } as any).flatMap((section) => section.sourceEventIds))
        ids = topic.sourceEventIds.filter((id) => !assigned.has(id))
      } else {
        ids = memoryTopicSections({ ...topic, sections: topic.memberships } as any).find((section) => section.key === sectionKey)?.sourceEventIds || []
      }
    }
    const offset = Number(params.get('offset'))
    const limit = Number(params.get('limit'))
    const items = ids.slice(offset, offset + limit).map((id) => allEvents.find((event) => event.id === id)!)
    return { ok: true, status: 200, json: async () => ({ namespace: params.get('namespace'), topicId, sectionKey: sectionKey || null, revision: backendDirectory.revision, items, total: ids.length, offset, limit, nextOffset: offset + items.length < ids.length ? offset + items.length : null }) }
  }))
  let definition: any
  const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = []
  runInNewContext(source, {
    URL, URLSearchParams, AbortController, localStorage, fetch: fetchMock,
    document: { body: { style: {} }, hidden: true, querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    window: {
      __ModuleLoader__: { load: (value: any) => { definition = value } },
      setTimeout: (fn: () => void, delay = 0) => { timers.push({ fn, delay, cleared: false }); return timers.length },
      clearTimeout: (id: number) => { if (timers[id - 1]) timers[id - 1]!.cleared = true },
      addEventListener: () => {}, removeEventListener: () => {}, localStorage,
    },
  })
  const components = definition.factory(() => React).__topicTest
  // Raw relations belong to the mock server; actual UI components receive the
  // same count-only contract as Dashboard. Preserve snapshot identity so the
  // conflict/recovery tests still exercise real directory refresh behavior.
  const directoryViews = new WeakMap<object, { fingerprint: string; view: any }>()
  const directoryView = (directory: any) => {
    const fingerprint = JSON.stringify(directory)
    const cached = directoryViews.get(directory)
    if (cached?.fingerprint === fingerprint) return cached.view
    const view = { ...directory, topics: directory.topics.map((topic: any) => {
      const { sourceEventIds, overview, ...navigation } = topic
      const ids = sourceEventIds ? [...new Set<string>(sourceEventIds)] : null
      const summarized = new Set<string>(overview.flatMap((part: any) => part.sourceEventIds || []))
      const sections = topic.sections || memoryTopicSectionNavigation({ overview, sourceEventIds: sourceEventIds || [], sections: topic.memberships })
      const assigned = new Set(ids ? memoryTopicSections({ overview, sourceEventIds: sourceEventIds || [], sections: topic.memberships }).flatMap((section) => section.sourceEventIds) : [])
      return { ...navigation,
        coverage: ids ? { totalEvents: ids.length, summarizedEvents: ids.filter((id) => summarized.has(id)).length, omittedEvents: ids.filter((id) => !summarized.has(id)).length, unassignedEvents: ids.filter((id) => !assigned.has(id)).length } : topic.coverage,
        overview: overview.map(({ sourceEventIds: references, ...part }: any) => ({ ...part, sourceEventCount: references ? new Set(references).size : part.sourceEventCount })),
        sections: topic.sections || sections,
      }
    }), bootstrap: directory.bootstrap ? { ...directory.bootstrap, failures: directory.bootstrap.failures.map(({ eventIds, ...failure }: any) => ({ ...failure, eventCount: eventIds ? new Set(eventIds).size : failure.eventCount })) } : null }
    directoryViews.set(directory, { fingerprint, view })
    return view
  }
  const renderNode = (value: any, path: string, visible: boolean): Rendered | null => {
    if (value === null || value === undefined || value === false) return null
    if (typeof value !== 'object') return { type: '#text', props: {}, children: [], text: String(value), visible }
    if (typeof value.type === 'function') {
      const previous = current
      current = { path, index: 0, callbackIndex: 0 }
      const props = { ...value.props, children: value.children }
      if (value.type === components.TopicDirectory && props.directory) props.directory = directoryView(props.directory)
      const element = value.type(props)
      current = previous
      return renderNode(element, path + '/body', visible)
    }
    const shown = visible && !value.props.hidden && value.props['aria-hidden'] !== true
    const children = value.children.flat(Infinity).map((child: any, index: number) => renderNode(child, path + '/' + (child?.props?.key ?? index), shown)).filter(Boolean) as Rendered[]
    return { type: value.type, props: value.props, children, text: children.map((child) => child.text).join(''), visible: shown }
  }
  return {
    ...components,
    fetch: fetchMock,
    dashboardLoader: (...args: any[]) => components.dashboardLoader(...args),
    seedHooks: (values: Record<number, any>) => { const slots: any[] = []; Object.entries(values).forEach(([key, value]) => { slots[Number(key)] = value }); hooks.set('root', slots) },
    render: (component: Element['type'], props: any) => {
      if (props.directory || props.topicDirectory) backendDirectory = props.directory || props.topicDirectory
      const tree = renderNode(React.createElement(component, props), 'root', true)!
      const effects = pendingEffects
      pendingEffects = []
      effects.forEach((effect) => effect())
      return tree
    },
    flushTimers: (maxDelay = 0) => {
      for (const timer of timers.splice(0)) {
        if (!timer.cleared && timer.delay <= maxDelay) timer.fn()
      }
    },
    flush: async () => { for (let step = 0; step < 50; step += 1) await Promise.resolve() },
  }
}

function find(tree: Rendered, predicate: (node: Rendered) => boolean): Rendered[] {
  return (predicate(tree) ? [tree] : []).concat(tree.children.flatMap((child) => find(child, predicate)))
}

describe('Dreaming directory controls', () => {
  it('keeps the directory focused on its entries after a Dreaming round', () => {
    const client = clientRenderer()
    const directory = fixture() as any
    directory.dreaming = { id: 'dream-1', sessionId: 'stratagate-dreaming:one', status: 'completed', updatedAt: '2026-10-04T00:00:00.000Z', changedBatches: 4, completed: 4, total: 4 } as any
    const completed = client.render(client.TopicDirectory, { directory, namespace: 'dsh:project:test', openEvent: vi.fn(), onOpenDreamingSession: vi.fn() })
    expect(find(completed, (node) => node.props['data-testid'] === 'stratagate-dreaming')).toHaveLength(0)
    expect(buttons(completed, 'AI 会看到的目录↗')).toHaveLength(1)
    directory.dreaming = { ...directory.dreaming, status: 'terminated' } as any
    const terminated = client.render(client.TopicDirectory, { directory, namespace: 'dsh:project:test', openEvent: vi.fn(), onOpenDreamingSession: vi.fn() })
    expect(terminated.text).not.toContain('已终止')
    expect(find(terminated, (node) => node.props['data-testid'] === 'stratagate-dreaming')).toHaveLength(0)
    const counts = find(terminated, (node) => node.props.className === 'sg-toc-cnt')
    expect(counts.map((node) => node.text)).toEqual(['20 条', '8 条', '12 条', '1 条', '1 条'])
    expect(counts[0]!.props.title).toBe('20 条事件')
    expect(find(terminated, (node) => node.props.className === 'sg-toc-col')).toHaveLength(0)
    expect(find(terminated, (node) => node.props.className === 'sg-toc-lead')).toHaveLength(0)
    expect(find(terminated, (node) => node.props.className === 'sg-toc-nav-arrow')).toHaveLength(3)
  })

  it('renders lightweight Markdown in section overview prose and default preview', () => {
    const client = clientRenderer()
    const directory = fixture() as any
    directory.topics[0].overview[0].text = '**源码评审校准（8/19） **: 检查 `weights.ts` 逻辑\n- 第一条要点\n- 第二条要点\n### 补充说明\n正文内容'
    const tree = client.render(client.TopicDirectory, { directory, namespace: 'dsh:project:test', openEvent: vi.fn() })
    const preview = find(tree, (node) => node.props.className === 'sg-book-preview')[0]!
    expect(find(preview, (node) => node.type === 'strong').map((n) => n.text)).toEqual(['源码评审校准（8/19）'])
    expect(find(preview, (node) => node.type === 'code').map((n) => n.text)).toEqual(['weights.ts'])
    expect(find(preview, (node) => node.type === 'li').map((n) => n.text)).toEqual(['第一条要点', '第二条要点'])
    expect(find(preview, (node) => node.props.className === 'sg-topic-md-subhead').map((n) => n.text)).toEqual(['补充说明'])
    expect(preview.text).not.toContain('**')
  })

  it('opens the real host session returned by the server, with the exact run identity', async () => {
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ sessionId: 'stratagate-dreaming:real' }) }))
    const onOpenDreamingSession = vi.fn()
    const tree = client.render(client.DreamingPanel, { namespace: 'test', active: true, available: true, onOpenDreamingSession,
      initialRun: { id: 'real', sessionId: 'stratagate-dreaming:real', status: 'running', completed: 0, total: 2 } })
    await buttons(tree, 'Dreaming 运行中')[0]!.props.onClick()
    expect(client.fetch.mock.calls[0]![0]).toContain('action=open-session')
    expect(client.fetch.mock.calls[0]![0]).toContain('id=real')
    expect(onOpenDreamingSession).toHaveBeenCalledWith('stratagate-dreaming:real')
  })
  it('starts an actual request and replaces the button with progress and controls', async () => {
    const run = { id: 'dream-1', status: 'running', activity: '正在查阅来源', completed: 1, total: 4, changedBatches: 0, changes: { editedEvents: 2, deletedEvents: 1, experiences: 1, items: [] }, calls: 2, estimatedTokens: 500, updatedAt: '2026-10-14T00:00:00Z' }
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ run }) }))
    const props = { namespace: 'test', active: true, available: true }
    let tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '启动 Dreaming')[0]!.props.onClick()
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain('Dreaming 运行中')
    expect(find(tree, node => node.props['aria-label'] === '暂停 Dreaming')).toHaveLength(1)
    expect(find(tree, node => node.props['aria-label'] === '终止 Dreaming')).toHaveLength(1)
    expect(find(tree, node => node.type === 'progress')).toHaveLength(0)
    expect(find(tree, node => node.props.className === 'sg-dreaming-nums')).toHaveLength(0)
    expect(client.fetch.mock.calls[0]![0]).toContain('action=start')
    expect(client.fetch.mock.calls[0]![0]).not.toContain('tokenLimit')
    expect(client.fetch.mock.calls[0]![1]).toMatchObject({ method: 'POST' })
  })

  it('retains progress on pause and sends the exact run ID for resume', async () => {
    const initialRun = { id: 'dream-paused', status: 'paused', completed: 2, total: 5, changedBatches: 1, changes: { editedEvents: 3, deletedEvents: 0, experiences: 2, items: [] }, calls: 4, estimatedTokens: 17769, tokenLimit: 1000 }
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ run: { ...initialRun, status: 'running' } }) }))
    const props = { namespace: 'test', initialRun, active: true, available: true, settings: true }
    const tree = client.render(client.DreamingPanel, props)
    const card = find(tree, node => node.props.className === 'sg-dreaming resting')
    expect(card).toHaveLength(1)
    const cardText = card[0]!.children.filter(child => child.type !== 'style').map(child => child.text).join('')
    expect(tree.text).toContain('⏸ 已暂停')
    expect(tree.text).toContain('✎3修改 Event')
    expect(tree.text).toContain('✦2提取经验')
    expect(cardText).not.toMatch(/\d+%|批次/)
    expect(cardText).not.toMatch(/消耗边界|token 上限|估算消耗|17769/)
    expect(find(card[0]!, node => node.type === 'input')).toHaveLength(0)
    expect(find(tree, node => node.type === 'input' && node.props['aria-label'] === '每日 Token 上限（万）')).toHaveLength(1)
    await buttons(tree, '继续')[0]!.props.onClick()
    expect(client.fetch.mock.calls[0]![0]).toContain('id=dream-paused')
    expect(client.fetch.mock.calls[0]![0]).toContain('action=resume')
    expect(client.fetch.mock.calls[0]![0]).not.toContain('tokenLimit')
    buttons(tree, '终止')[0]!.props.onClick({ currentTarget: null })
    const confirmTree = client.render(client.DreamingPanel, props)
    expect(confirmTree.text).toContain('终止本轮 Dreaming？')
    expect(confirmTree.text).toContain('已修改的事件与经验会保留')
    expect(confirmTree.text).not.toContain('批。')
  })

  it('persists Dreaming auto-run, workspace auto-run, and daily token budget settings without legacy letter switch', async () => {
    let state = { autoEnabled: true, workspaceAutoEnabled: true, dailyTokenBudget: 5_000_000 }
    const client = clientRenderer(true, async (url: string, init?: { method?: string; body?: string }) => {
      if (url.includes('action=settings') && init?.method === 'POST') {
        state = { ...state, ...JSON.parse(init.body || '{}') }
        return { ok: true, status: 200, json: async () => ({ settings: state, workspaceAvailable: true, usage: { day: '2026-11-24', effectiveTokens: 1_250_000, cacheReadTokens: 4_600_000, cacheReadWeight: 0.1, calls: 6, budget: state.dailyTokenBudget, budgetExceeded: false } }) }
      }
      return { ok: true, status: 200, json: async () => ({ run: null, available: true, workspaceAvailable: true, settings: state, usage: { day: '2026-11-24', effectiveTokens: 1_250_000, cacheReadTokens: 4_600_000, cacheReadWeight: 0.1, calls: 6, budget: state.dailyTokenBudget, budgetExceeded: false } }) }
    })
    const props = { namespace: 'test', active: true, available: true, settings: true }
    client.render(client.DreamingPanel, props)
    client.flushTimers(0)
    await client.flush()
    let tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain('已用 125 万 / 500 万（6 次调用）')
    expect(tree.text).toContain('缓存命中 460 万已按 0.1 倍折算')
    expect(find(tree, node => node.props['aria-label'] === '每日自动来信')).toHaveLength(0)
    const autoSwitch = find(tree, node => node.props['aria-label'] === '自动 Dreaming（全局）')[0]!
    expect(autoSwitch.props['aria-checked']).toBe(true)
    await autoSwitch.props.onClick()
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    expect(find(tree, node => node.props['aria-label'] === '自动 Dreaming（全局）')[0]!.props['aria-checked']).toBe(false)
    const wsSwitch = find(tree, node => node.props['aria-label'] === '本工作区自动 Dreaming')[0]!
    expect(wsSwitch.props['aria-checked']).toBe(true)
    await wsSwitch.props.onClick()
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    expect(find(tree, node => node.props['aria-label'] === '本工作区自动 Dreaming')[0]!.props['aria-checked']).toBe(false)
    const budgetInput = find(tree, node => node.props['aria-label'] === '每日 Token 上限（万）')[0]!
    budgetInput.props.onChange({ target: { value: '800' } })
    tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '保存')[0]!.props.onClick()
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain('已用 125 万 / 800 万（6 次调用）')
    expect(state).toEqual({ autoEnabled: false, workspaceAutoEnabled: false, dailyTokenBudget: 8_000_000 })
  })

  it('auto-collapses completed and terminated runs while keeping concise history and revert links', async () => {
    const recentRuns = [{ runId: 'run-done', createdAt: '2026-12-08T01:00:00.000Z', revertibleCount: 2, totalCount: 2, items: [] }]
    for (const status of ['completed', 'terminated'] as const) {
      const client = clientRenderer(true, async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          run: { id: 'run-done', sessionId: 'stratagate-dreaming:run-done', status, scope: 'memory', changes: { editedEvents: 2, deletedEvents: 0, experiences: 1, items: [] } },
          recentRuns,
          workspaceAvailable: true,
          settings: { autoEnabled: true, workspaceAutoEnabled: true, dailyTokenBudget: 5_000_000, dailyLettersEnabled: true },
          usage: { day: '2026-12-08', effectiveTokens: 0, calls: 0, budget: 5_000_000, budgetExceeded: false },
        }),
      }))
      const props = { namespace: 'test', active: true, available: true, settings: true }
      client.render(client.DreamingPanel, props)
      client.flushTimers(0)
      await client.flush()
      const tree = client.render(client.DreamingPanel, props)
      expect(find(tree, node => node.props.className === 'sg-dreaming-done')).toHaveLength(0)
      expect(buttons(tree, '上次记录')).toHaveLength(1)
      expect(buttons(tree, '撤销改动 (2)')).toHaveLength(1)
    }
  })

  it('shows the structured missing-history reason without navigating', async () => {
    const run = { id: 'r', sessionId: 'old', status: 'completed', scope: 'memory', changes: { items: [] } }
    const reason = '上次整理的宿主会话记录已不存在或已被清理；已保存的记忆改动仍保留。'
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ available: false, reason }) }))
    const open = vi.fn()
    const props = { namespace: 'test', initialRun: run, active: true, available: true, settings: true, onOpenDreamingSession: open }
    let tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '上次记录')[0]!.props.onClick()
    tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain(reason)
    expect(open).not.toHaveBeenCalled()
  })

  it('passes the archive state to host navigation for completed history', async () => {
    const run = { id: 'r', sessionId: 'old', status: 'completed', scope: 'memory', changes: { items: [] } }
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ sessionId: 'old', archived: true }) }))
    const open = vi.fn()
    const props = { namespace: 'test', initialRun: run, active: true, available: true, settings: true, onOpenDreamingSession: open }
    const tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '上次记录')[0]!.props.onClick()
    expect(open).toHaveBeenCalledWith('old', true)
  })

  it.each(['sessions.retain: unknown session old', 'network failure'])('shows navigation failure inline: %s', async message => {
    const run = { id: 'r', sessionId: 'old', status: 'completed', scope: 'memory', changes: { items: [] } }
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ sessionId: 'old' }) }))
    const props = { namespace: 'test', initialRun: run, active: true, available: true, settings: true,
      onOpenDreamingSession: async () => { throw new Error(message) } }
    let tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '上次记录')[0]!.props.onClick()
    tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain(message.startsWith('sessions.retain') ? '已保存的记忆改动仍保留' : message)
    if (message.startsWith('sessions.retain')) expect(tree.text).not.toContain(message)
  })

  it('disables resume and surfaces an inline archived notice when the paused Dreaming session is archived', async () => {
    const pausedArchived = {
      id: 'dream-arch',
      sessionId: 'stratagate-dreaming:dream-arch',
      status: 'paused',
      scope: 'memory',
      phase: 'gather',
      sessionArchived: true,
      pauseReason: 'archived',
      reason: '整理会话已归档，请先在侧栏取消归档再继续，或终止本轮。',
      changes: { editedEvents: 1, deletedEvents: 0, experiences: 0, items: [] },
    }
    const client = clientRenderer(false, async () => ({ ok: true, status: 200, json: async () => ({ run: pausedArchived, workspaceAvailable: true }) }))
    const settingsTree = client.render(client.DreamingPanel, { namespace: 'test', initialRun: pausedArchived, active: true, available: true, settings: true })
    expect(settingsTree.text).toContain('⏸ 会话已归档')
    expect(settingsTree.text).toContain('请先在侧栏取消归档再继续')
    expect(buttons(settingsTree, '继续')[0]!.props.disabled).toBe(true)
    expect(buttons(settingsTree, '终止')[0]!.props.disabled).toBeFalsy()

    const overviewTree = client.render(client.DreamingPanel, { namespace: 'test', initialRun: pausedArchived, active: true, available: true, settings: false })
    expect(overviewTree.text).toContain('会话已归档')
    expect(overviewTree.text).toContain('请先在侧栏取消归档再继续')
    const overviewResume = find(overviewTree, node => node.type === 'button' && node.props['aria-label'] === '继续 Dreaming')[0]!
    expect(overviewResume.props.disabled).toBe(true)
  })

  it('keeps the per-workspace auto-Dreaming switch interactive and supports memory-only Dreaming notice when local directory is missing', async () => {
    const client = clientRenderer(true, async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        run: null,
        workspaceAvailable: false,
        workspaceUnavailableReason: '工作区目录不存在，无法整理。请先重新打开对应目录。',
        settings: { autoEnabled: true, workspaceAutoEnabled: true, dailyTokenBudget: 5_000_000, dailyLettersEnabled: true },
        usage: { day: '2026-12-08', effectiveTokens: 0, calls: 0, budget: 5_000_000, budgetExceeded: false },
      }),
    }))
    const props = { namespace: 'test', active: true, available: true, settings: true }
    client.render(client.DreamingPanel, props)
    client.flushTimers(0)
    await client.flush()
    const tree = client.render(client.DreamingPanel, props)
    expect(tree.text).toContain('工作区目录不存在，无法整理')
    expect(find(tree, node => node.type === 'button' && node.props.className?.includes('sg-dreaming-setting-start'))[0]!.props.disabled).toBe(true)
    expect(find(tree, node => node.props['aria-label'] === '本工作区自动 Dreaming')[0]!.props.disabled).toBe(false)

    // When the host falls back to memory-only Dreaming (workspaceAvailable=true with informational reason),
    // the notice renders in neutral info style while both start and auto-Dreaming switch remain enabled.
    const memoryOnlyClient = clientRenderer(true, async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        run: null,
        workspaceAvailable: true,
        workspaceUnavailableReason: '未找到本地项目目录，本次 Dreaming 将仅基于记忆库内容（不读取本地代码）。',
        settings: { autoEnabled: true, workspaceAutoEnabled: true, dailyTokenBudget: 5_000_000, dailyLettersEnabled: true },
        usage: { day: '2026-12-08', effectiveTokens: 0, calls: 0, budget: 5_000_000, budgetExceeded: false },
      }),
    }))
    memoryOnlyClient.render(memoryOnlyClient.DreamingPanel, props)
    memoryOnlyClient.flushTimers(0)
    await memoryOnlyClient.flush()
    const memoryOnlyTree = memoryOnlyClient.render(memoryOnlyClient.DreamingPanel, props)
    expect(memoryOnlyTree.text).toContain('仅基于记忆库内容')
    expect(find(memoryOnlyTree, node => node.props.className === 'sg-dreaming-workspace-warn')).toHaveLength(0)
    expect(find(memoryOnlyTree, node => node.props.className === 'sg-dreaming-reason')).toHaveLength(1)
    expect(find(memoryOnlyTree, node => node.type === 'button' && node.props.className?.includes('sg-dreaming-setting-start'))[0]!.props.disabled).toBe(false)
    expect(find(memoryOnlyTree, node => node.props['aria-label'] === '本工作区自动 Dreaming')[0]!.props.disabled).toBe(false)
  })

  it('opens zero-cost briefings and archived legacy letters on request during an independent Dreaming run', async () => {
    const letterDates = ['2026-11-19', '2026-11-18']
    const client = clientRenderer(true, async (url: string) => {
      const date = new URL(url, 'http://localhost').searchParams.get('date')
      return { ok: true, status: 200, json: async () => date === '2026-11-19'
        ? { date, title: '记忆整理简报', source: 'briefing', paragraphs: ['本轮已清理重复草稿并更新长期记忆地图。'], signature: 'StrataGate · Dreaming',
            reports: [{ changes: { deletedEvents: 1, items: [
              { kind: 'event-delete', label: '旧草稿', detail: '重复记录。' },
              { kind: 'directory-md', label: '长期记忆地图（directory.md）', detail: '已合并架构章节' },
            ] } }] }
        : date
        ? { date, title: '写给那一天', source: 'legacy', paragraphs: ['今天终于搞定构建缓存。'], signature: '小墨',
            reports: [{ changes: { deletedEvents: 1, items: [{ kind: 'event-delete', label: '旧草稿', detail: '重复记录。' }] } }] }
        : { run: { id: 'new-run', status: 'running' }, letterDates } }
    })
    const props = { namespace: 'test', active: true, available: true, initialRun: { id: 'prior-run', status: 'completed' } }
    const initial = client.render(client.DreamingPanel, props)
    await buttons(initial, '启动 Dreaming')[0]!.props.onClick()
    let tree = client.render(client.DreamingPanel, props)
    expect(find(tree, node => node.type === 'dialog')).toHaveLength(0)
    buttons(tree, '读来信')[0]!.props.onClick()
    client.render(client.DreamingPanel, props)
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    let dialog = find(tree, node => node.type === 'dialog')[0]!
    expect(dialog.text).toContain('整理简报')
    expect(dialog.text).toContain('删除 1 个事件 · 更新记忆地图')
    expect(dialog.text).toContain('旧草稿重复记录。')
    expect(dialog.text).toContain('更新长期记忆地图')
    expect(dialog.text).not.toContain('每日笔记')
    buttons(dialog, '2026.11.18')[0]!.props.onClick()
    client.render(client.DreamingPanel, props)
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    dialog = find(tree, node => node.type === 'dialog')[0]!
    expect(client.fetch.mock.calls.at(-1)![0]).toContain('date=2026-11-18')
    expect(dialog.text).toContain('历史来信')
    expect(dialog.text).toContain('今天终于搞定构建缓存。')
  })

  it('keeps an error visible when a control request fails and never claims success', async () => {
    const client = clientRenderer(false, async () => ({ ok: false, status: 409, json: async () => ({ error: '任务已变化' }) }))
    const props = { namespace: 'test', active: true, available: true }
    let tree = client.render(client.DreamingPanel, props)
    await buttons(tree, '启动 Dreaming')[0]!.props.onClick()
    await client.flush()
    tree = client.render(client.DreamingPanel, props)
    expect(find(tree, node => node.props.role === 'alert')[0]!.text).toContain('任务已变化')
    expect(buttons(tree, '启动 Dreaming')).toHaveLength(1)
    expect(buttons(tree, '暂停')).toHaveLength(0)
  })
})
function buttons(tree: Rendered, text?: string) {
  return find(tree, (node) => node.visible && node.type === 'button' && (!text || node.text.replace(/\d+\s*条→?(?=›$)/, '') === text))
}
function eventFixture() {
  return Array.from({ length: 26 }, (_, index) => ({ id: 'event-' + (index + 1), title: '历史事件 ' + (index + 1), status: 'active', createdAt: '2026-10-04T00:00:00.000Z' }))
}
function fixture() {
  const events = eventFixture()
  const topic = (id: string, title: string, parts: any[]): { id: string; title: string; description: string; overview: any[]; sourceEventIds: string[]; coverage: any; memberships?: any[] } => ({ id, title, description: title + '的历史与进展', overview: parts, sourceEventIds: parts.flatMap((part) => part.sourceEventIds), coverage: { totalEvents: 20, summarizedEvents: 20, omittedEvents: 0 } })
  return {
    revision: 'revision-1',
    pending: { total: 1 },
    topics: [
      topic('topic-a', '记忆架构', [
        { kind: 'history', text: '八条事件的完整发展脉络', sourceEventIds: events.slice(0, 8).map(({ id }) => id) },
        { kind: 'decision', text: '关键决定总览', sourceEventIds: events.slice(8, 20).map(({ id }) => id) },
      ]),
      topic('topic-b', '求职与实习', [{ kind: 'scope', text: '正在讨论的机会', sourceEventIds: [events[20]!.id] }]),
    ],
    bootstrap: { status: 'completed', total: 26, completed: 26, failedEvents: 0, failures: [] as any[] },
    context: '记忆目录：记忆架构；求职与实习',
  }
}

function pageReply(url: string, items: any[], total: number, nextOffset: number | null) {
  const params = new URL(url, 'http://localhost').searchParams
  return { ok: true, status: 200, json: async () => ({ namespace: params.get('namespace'), topicId: params.get('topicId'), sectionKey: params.get('sectionKey') || null, revision: params.get('expectedRevision'), items, total, offset: Number(params.get('offset')), limit: Number(params.get('limit')), nextOffset }) }
}

describe('Topic Directory client interactions', () => {
  it('opens all actually injected context in a floating window without expanding chapters or reading Events', async () => {
    const client = clientRenderer(true)
    const directory = fixture()
    directory.context = '[StrataGate 记忆目录]\n仅供导航，不是事实证据。\n共 2 项；分类：work（工作与结果 2）。目录已裁剪；完整目录用 memory_list_topics(category, offset) 分页。\n- topic-a：记忆架构'
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.type === 'pre')).toHaveLength(0)
    expect(tree.text).not.toContain('…… 此处仅显示部分章节与小节。')
    const chapterButtons = () => find(tree, (node) => node.props.className === 'sg-topic-chapter-toggle')
    for (const button of chapterButtons()) button.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    expect(chapterButtons().every((button) => button.props['aria-expanded'] === false)).toBe(true)
    buttons(tree, 'AI 会看到的目录↗')[0]!.props.onClick()
    client.render(client.TopicDirectory, props); await client.flush(); tree = client.render(client.TopicDirectory, props)
    expect(chapterButtons()).toHaveLength(directory.topics.length)
    expect(chapterButtons().every((button) => button.props['aria-expanded'] === false)).toBe(true)
    expect(find(tree, (node) => node.props.role === 'dialog')).toHaveLength(1)
    expect(find(tree, (node) => node.type === 'pre')[0]!.text).toBe(directory.context)
    expect(tree.text).toContain('以下目录内容默认提供给 AI')
    expect(client.fetch).not.toHaveBeenCalled()
    buttons(tree, '×')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.props.role === 'dialog')).toHaveLength(0)
    expect(client.fetch).not.toHaveBeenCalled()
  })

  it('does not label a complete or absent context as truncated', () => {
    const client = clientRenderer()
    const directory = fixture()
    directory.context = '[StrataGate 记忆目录]\n仅供导航，不是事实证据。\n- topic-a：目录已裁剪 的处理记录'
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, 'AI 会看到的目录↗')).toHaveLength(1)
    expect(tree.text).not.toContain('部分章节与小节')
    expect(buttons(tree, '查看完整目录')).toHaveLength(0)
    directory.context = ''
    tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.props.className === 'sg-topic-context')).toHaveLength(0)
    expect(buttons(tree, 'AI 会看到的目录↗')[0]!.props.disabled).toBe(true)
    expect(buttons(tree, '查看完整目录')).toHaveLength(0)
  })

  it('shows independently assigned Events without a summary or an other-events bucket', async () => {
    const client = clientRenderer(true); const directory = fixture();
    directory.topics = [directory.topics[0]!]; const chapter = directory.topics[0]!;
    chapter.overview = []; chapter.sourceEventIds = ['event-1', 'event-2'];
    chapter.memberships = [{ title: '研究方向', sourceEventIds: ['event-1', 'event-2'] }];
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() };
    let tree = client.render(client.TopicDirectory, props);
    expect(find(tree, (node) => node.props.className === 'sg-topic-other-events')).toHaveLength(0);
    buttons(tree, '1.1研究方向›')[0]!.props.onClick();
    client.render(client.TopicDirectory, props); await client.flush(); tree = client.render(client.TopicDirectory, props);
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id']).map(({ text }) => text))
      .toEqual(['1.1.1历史事件 1↗', '1.1.2历史事件 2↗']);
    expect(buttons(tree, '1.1.0总览›')).toHaveLength(0);
  });

  it('groups same-named paragraphs of different kinds into stable named sections', () => {
    const client = clientRenderer()
    const sections = client.topicSections({ sections: memoryTopicSectionNavigation({ sourceEventIds: ['E1', 'E2'], overview: [
      { kind: 'history', title: '界面与交互', text: 'UI 历史', sourceEventIds: ['E1'] },
      { kind: 'history', title: 'DSH 兼容', text: '兼容性历史', sourceEventIds: ['E2'] },
      { kind: 'decision', title: '界面与交互', text: 'UI 决定', sourceEventIds: ['E1', 'E2'] },
    ] }) })
    expect(sections.map((section: any) => section.uiTitle)).toEqual(['界面与交互', 'DSH 兼容'])
    expect(sections.map((section: any) => section.uiKey)).toEqual([memoryTopicSectionKey('界面与交互'), memoryTopicSectionKey('DSH 兼容')])
    expect(sections[0].sourceEventCount).toBe(2)
    expect(sections[0].paragraphs.map((part: any) => part.text)).toEqual(['UI 历史', 'UI 决定'])
  })

  it('keeps .1 and .2 numbers when a new Event section is prepended by the projector', () => {
    const client = clientRenderer()
    const directory = fixture()
    const chapter = directory.topics[0]!
    chapter.overview[0].title = '界面与交互'
    chapter.overview[1].title = 'DSH 兼容'
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '1.1界面与交互›')).toHaveLength(1)
    expect(buttons(tree, '1.2DSH 兼容›')).toHaveLength(1)
    buttons(tree, '1.1界面与交互›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    chapter.sourceEventIds.push('event-26')
    chapter.overview.unshift({ kind: 'change', title: '发布与版本', text: '新增发布', sourceEventIds: ['event-26'] })
    directory.revision = 'revision-2'
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '1.1界面与交互›')[0]!.props['aria-expanded']).toBe(true)
    expect(buttons(tree, '1.2DSH 兼容›')).toHaveLength(1)
    expect(buttons(tree, '1.3发布与版本›')).toHaveLength(1)
    expect(buttons(tree, '1.1.0总览›')).toHaveLength(1)
  })


  it('keeps Event book numbers and .0 paragraph order after a same-section proposal prepends a new source', async () => {
    const client = clientRenderer(true); const directory = fixture();
    const chapter = directory.topics[0]!;
    chapter.overview = [{ kind: 'history', title: '界面与交互', text: '原段落', sourceEventIds: ['event-1', 'event-2'] }];
    chapter.sourceEventIds = ['event-1', 'event-2'];
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() };
    let tree = client.render(client.TopicDirectory, props);
    buttons(tree, '1.1界面与交互›')[0]!.props.onClick();
    client.render(client.TopicDirectory, props); await client.flush(); tree = client.render(client.TopicDirectory, props);
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id']).map(({ text }) => text))
      .toEqual(['1.1.1历史事件 1↗', '1.1.2历史事件 2↗']);
    chapter.sourceEventIds.push('event-3');
    chapter.overview.unshift({ kind: 'change', title: '界面与交互', text: '新增段落', sourceEventIds: ['event-3'] });
    directory.revision = 'revision-2';
    client.render(client.TopicDirectory, props); await client.flush();
    client.render(client.TopicDirectory, props); await client.flush(); tree = client.render(client.TopicDirectory, props);
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id']).map(({ text }) => text))
      .toEqual(['1.1.1历史事件 1↗', '1.1.2历史事件 2↗', '1.1.3历史事件 3↗']);
    expect(find(tree, (node) => node.visible && node.props.className === 'sg-topic-overview-text').map(({ text }) => text))
      .toEqual(['原段落', '新增段落']);
  });

  it('uses stable section identity for shared-source ties even when paragraph order changes', () => {
    const topic = { sourceEventIds: ['E1'], overview: [
      { kind: 'history' as const, title: '界面与交互', text: '界面', sourceEventIds: ['E1'] },
      { kind: 'decision' as const, title: 'DSH 兼容', text: '兼容', sourceEventIds: ['E1'] },
    ] }
    const first = memoryTopicSections(topic).map(({ key }) => key)
    topic.overview.reverse()
    expect(memoryTopicSections(topic).map(({ key }) => key)).toEqual(first)
  })

  it('posts the selected failed batch once and refreshes only after it is queued', async () => {
    let resolve!: (value: any) => void
    const client = clientRenderer(true, (url: string, options: any) => {
      expect(new URL(url, 'http://localhost').pathname).toBe('/api/stratagate/topics/retry')
      expect(options.method).toBe('POST')
      return new Promise((done) => { resolve = done })
    })
    const refresh = vi.fn()
    const props = { failure: { jobId: 'failed-12', eventCount: 12 }, namespace: 'workspace-a', revision: 'revision-a', onDirectoryChanged: refresh }
    let tree = client.render(client.TopicRetryButton, props)
    const button = buttons(tree, '重新归类这 12 条')[0]!
    const run = button.props.onClick()
    button.props.onClick()
    tree = client.render(client.TopicRetryButton, props)
    expect(buttons(tree, '正在提交…')[0]!.props.disabled).toBe(true)
    expect(client.fetch).toHaveBeenCalledTimes(1)
    const params = new URL(String(client.fetch.mock.calls[0]![0]), 'http://localhost').searchParams
    expect(Object.fromEntries(params)).toEqual({ namespace: 'workspace-a', jobId: 'failed-12', expectedRevision: 'revision-a' })
    expect(refresh).not.toHaveBeenCalled()
    resolve({ ok: true, json: async () => ({ status: 'pending', jobId: 'retry-12' }) })
    await run
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('aborts a retry on workspace changes and ignores a late result instead of refreshing the new workspace', async () => {
    let resolve!: (value: any) => void
    let signal!: AbortSignal
    const client = clientRenderer(true, (_url: string, options: any) => {
      signal = options.signal
      return new Promise((done) => { resolve = done })
    })
    const refresh = vi.fn()
    const props = { failure: { jobId: 'failed', eventCount: 2 }, namespace: 'workspace-a', revision: 'revision-a', onDirectoryChanged: refresh }
    let tree = client.render(client.TopicRetryButton, props)
    const run = buttons(tree, '重新归类这 2 条')[0]!.props.onClick()
    props.namespace = 'workspace-b'
    props.revision = 'revision-b'
    client.render(client.TopicRetryButton, props)
    expect(signal.aborted).toBe(true)
    tree = client.render(client.TopicRetryButton, props)
    expect(buttons(tree, '重新归类这 2 条')[0]!.props.disabled).toBe(false)
    resolve({ ok: true, json: async () => ({ status: 'pending' }) })
    await run
    expect(refresh).not.toHaveBeenCalled()
  })

  it('keeps a failed submission retryable and reloads on a stale failure conflict', async () => {
    let status = 503
    const client = clientRenderer(true, async () => ({ ok: false, status, json: async () => ({ error: 'failed' }) }))
    const refresh = vi.fn()
    const props = { failure: { jobId: 'failed', eventCount: 1 }, namespace: 'workspace-a', revision: 'revision-a', onDirectoryChanged: refresh }
    let tree = client.render(client.TopicRetryButton, props)
    await buttons(tree, '重新归类这 1 条')[0]!.props.onClick()
    tree = client.render(client.TopicRetryButton, props)
    expect(tree.text).toContain('提交失败，请重试。')
    expect(buttons(tree, '重新归类这 1 条')[0]!.props.disabled).toBe(false)
    status = 409
    await buttons(tree, '重新归类这 1 条')[0]!.props.onClick()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('uses count-only navigation for a large uncovered section and lazily reads its first nine rows', async () => {
    const client = clientRenderer(true, async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      expect(parsed.searchParams.get('sectionKey')).toBe('uncovered')
      return pageReply(url, eventFixture().slice(8, 17), 9_992, 9)
    })
    const directory = { ...fixture(), topics: [{
      id: 'large-topic', title: '大型正式主题', description: '完整关系仅在服务端',
      coverage: { totalEvents: 10_000, summarizedEvents: 8, omittedEvents: 9_992 },
      overview: [{ kind: 'history', text: '八条事件总览', sourceEventCount: 8 }],
      sections: [{ key: memoryTopicSectionKey('发展脉络'), title: '发展脉络', sourceEventCount: 8, paragraphs: [{ kind: 'history', text: '八条事件总览', sourceEventCount: 8 }] }],
    }] }
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(client.fetch).toHaveBeenCalledTimes(0)
    const details = find(tree, (node) => node.props.className === 'sg-topic-other-events')[0]!
    expect(details.text).toContain('待归类事件 · 9992')
    details.props.onToggle({ currentTarget: { open: true } })
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    expect(buttons(tree, '还有 9983 条事件 · 展开全部')).toHaveLength(1)
    expect(client.fetch).toHaveBeenCalledTimes(1)
  })

  it('forces a fresh dashboard over an in-flight poll and ignores its later old data and ETag', async () => {
    const namespace = 'dsh:project:test'
    const overview = { namespaces: [{ namespace, events: 21 }] }
    const makeData = (revision: string, title: string) => {
      const directory = { ...fixture(), revision }
      directory.topics[0]!.title = title
      return { events: [], graph: { nodes: [], edges: [] }, blocks: [], openBlock: null, conversations: [], activeThreadId: null, audit: [], topicDirectory: directory, pagination: {} }
    }
    const oldData = makeData('revision-A', '旧版本记忆 A')
    const newData = makeData('revision-B', '新版本记忆 B')
    const dashboardReply = (data: any, etag: string) => ({ ok: true, status: 200, headers: { get: () => etag }, json: async () => ({ namespace, overview, processing: false, data }) })
    const pending: Array<{ signal: AbortSignal; resolve: (value: any) => void; options: any }> = []
    let request = 0
    const client = clientRenderer(true, (url: string, options: any) => {
      // The header star button also fetches; keep the sequence on dashboards.
      if (!String(url).startsWith('/api/stratagate/dashboard')) return Promise.resolve({ ok: false, status: 403, json: async () => ({}) })
      request += 1
      if (request === 1) return Promise.resolve(dashboardReply(oldData, 'etag-A'))
      if (request === 4) return Promise.resolve({ ok: true, status: 304, headers: { get: () => 'etag-B' } })
      return new Promise((resolve) => pending.push({ signal: options.signal, resolve, options }))
    })
    client.seedHooks({ 0: overview, 1: namespace, 5: 'long', 8: oldData, 11: false, 20: { current: namespace } })
    const props = { useWorkspaces: (select: any) => select({ items: [] }), useSessions: (select: any) => select({ byId: {} }) }
    client.render(client.MemoryPage, props)
    await client.flush()
    let tree = client.render(client.MemoryPage, props)
    expect(buttons(tree, '第一章旧版本记忆 A›')).toHaveLength(1)
    const oldPoll = client.dashboardLoader(namespace, { background: true })
    expect(pending).toHaveLength(1)
    const forced = client.dashboardLoader(namespace, { background: true, force: true })
    expect(pending).toHaveLength(2)
    expect(pending[0]!.signal.aborted).toBe(true)
    pending[1]!.resolve(dashboardReply(newData, 'etag-B'))
    await forced
    tree = client.render(client.MemoryPage, props)
    expect(buttons(tree, '第一章新版本记忆 B›')).toHaveLength(1)
    pending[0]!.resolve(dashboardReply(oldData, 'etag-A-late'))
    await oldPoll
    tree = client.render(client.MemoryPage, props)
    expect(buttons(tree, '第一章新版本记忆 B›')).toHaveLength(1)
    expect(buttons(tree, '第一章旧版本记忆 A›')).toHaveLength(0)
    await client.dashboardLoader(namespace, { background: true })
    const lastDashboard = client.fetch.mock.calls.filter((call: any[]) => String(call[0]).startsWith('/api/stratagate/dashboard')).at(-1)!
    expect(lastDashboard[1].headers['If-None-Match']).toBe('etag-B')
  })

  it('groups repeated unnamed kinds into one section and preserves server chapter order', () => {
    const client = clientRenderer()
    const directory = fixture()
    directory.topics[0]!.overview.push({ kind: 'history', text: '另一段发展脉络', sourceEventIds: ['event-26'] })
    directory.topics[0]!.sourceEventIds.push('event-26')
    directory.topics[1]!.id = 'topic-0'
    const tree = client.render(client.TopicDirectory, { directory, namespace: 'dsh:project:test', openEvent: vi.fn() })
    expect(buttons(tree, '1.1发展脉络›')).toHaveLength(1)
    expect(buttons(tree).some((node) => node.text.includes('（二）'))).toBe(false)
    expect(buttons(tree, '1.2关键设计决策›')).toHaveLength(1)
    expect(find(tree, (node) => node.props.className === 'sg-topic-chapter').map((node) => node.props['data-topic-id'])).toEqual(['topic-a', 'topic-0'])
  })

  it('reads pending events only after opening its lightweight entry', async () => {
    const client = clientRenderer(true)
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(client.fetch).toHaveBeenCalledTimes(0)
    const pending = find(tree, (node) => node.props.className === 'sg-topic-pending-toggle')[0]!
    expect(pending.props['aria-expanded']).toBe(false)
    pending.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(client.fetch).toHaveBeenCalledTimes(1)
    expect(new URL(client.fetch.mock.calls[0]![0], 'http://localhost').searchParams.get('topicId')).toBe('pending')
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(1)
    const trigger = {}
    buttons(tree).find((node) => node.props['data-topic-event-id'] === 'event-22')!.props.onClick({ currentTarget: trigger })
    expect(props.openEvent).toHaveBeenCalledWith(eventFixture()[21], trigger)
  })

  it('clears cached rows immediately when the revision changes, then reads the new safe page', async () => {
    const client = clientRenderer(true)
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).some((node) => node.props['data-topic-event-id'] === 'event-1')).toBe(true)
    props.directory = { ...fixture(), revision: 'revision-2' }
    props.directory.topics[0]!.overview[0].sourceEventIds = ['event-25']
    props.directory.topics[0]!.sourceEventIds.push('event-25')
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(0)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id']).map((node) => node.props['data-topic-event-id'])).toEqual(['event-25'])
    expect(client.fetch).toHaveBeenCalledTimes(2)
  })

  it('aborts a previous workspace read and ignores its response even when the transport resolves it late', async () => {
    const pending: Array<{ url: string; signal: AbortSignal; resolve: (value: any) => void }> = []
    const client = clientRenderer(true, (url: string, options: any) => new Promise((resolve) => pending.push({ url, signal: options.signal, resolve })))
    const props = { directory: fixture(), namespace: 'dsh:project:old', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    expect(pending).toHaveLength(1)
    props.namespace = 'dsh:project:new'
    props.directory = { ...fixture(), revision: 'revision-new' }
    props.directory.topics[0]!.overview[0].sourceEventIds = ['event-25']
    props.directory.topics[0]!.sourceEventIds.push('event-25')
    tree = client.render(client.TopicDirectory, props)
    expect(pending[0]!.signal.aborted).toBe(true)
    expect(pending).toHaveLength(2)
    pending[0]!.resolve(pageReply(pending[0]!.url, [eventFixture()[0]], 8, null))
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(0)
    pending[1]!.resolve(pageReply(pending[1]!.url, [eventFixture()[24]], 1, null))
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id']).map((node) => node.props['data-topic-event-id'])).toEqual(['event-25'])
  })

  it('retries a failed additional page without repeating the first nine events', async () => {
    let request = 0
    const events = eventFixture().slice(8, 20)
    const client = clientRenderer(true, async (url: string) => {
      request += 1
      if (request === 2) return { ok: false, status: 503, json: async () => ({ error: 'Temporary failure' }) }
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
      return pageReply(url, events.slice(offset, offset + 9), 12, offset === 0 ? 9 : null)
    })
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.2关键设计决策›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    buttons(tree, '还有 3 条事件 · 展开全部')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    expect(buttons(tree, '重新读取事件')).toHaveLength(1)
    buttons(tree, '重新读取事件')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(12)
    expect(buttons(tree, '重新读取事件')).toHaveLength(0)
    expect(client.fetch.mock.calls.map((call: any[]) => new URL(String(call[0]), 'http://localhost').searchParams.get('offset'))).toEqual(['0', '9', '9'])
  })

  it('aborts loading all on collapse and does not append a late remaining page', async () => {
    let delayed: { url: string; signal: AbortSignal; resolve: (value: any) => void } | undefined
    const events = eventFixture().slice(8, 20)
    const client = clientRenderer(true, (url: string, options: any) => {
      if (new URL(url, 'http://localhost').searchParams.get('offset') === '0') return Promise.resolve(pageReply(url, events.slice(0, 9), 12, 9))
      return new Promise((resolve) => { delayed = { url, signal: options.signal, resolve } })
    })
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.2关键设计决策›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    buttons(tree, '还有 3 条事件 · 展开全部')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    expect(delayed).toBeDefined()
    buttons(tree, '收起多余事件')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    expect(delayed!.signal.aborted).toBe(true)
    delayed!.resolve(pageReply(delayed!.url, events.slice(9), 12, null))
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    expect(buttons(tree, '还有 3 条事件 · 展开全部')).toHaveLength(1)
  })

  it('blocks a stale revision after 409 but permits A again after observing B', async () => {
    let request = 0
    const client = clientRenderer(true, async (url: string) => {
      request += 1
      if (request === 1) return { ok: false, status: 409, json: async () => ({ code: 'directory-changed', error: 'Directory changed' }) }
      return pageReply(url, eventFixture().slice(0, 8), 8, null)
    })
    const onDirectoryChanged = vi.fn()
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn(), onDirectoryChanged }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(onDirectoryChanged).toHaveBeenCalledTimes(1)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(0)
    expect(buttons(tree, '重新读取目录')).toHaveLength(1)
    expect(find(tree, (node) => node.props.className === 'sg-topic-context' || node.type === 'pre')).toHaveLength(0)
    expect(request).toBe(1)
    props.directory = { ...fixture(), revision: 'revision-B' }
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(8)
    buttons(tree, 'AI 会看到的目录↗')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.type === 'pre')).toHaveLength(1)
    props.directory = fixture()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(8)
    expect(request).toBe(3)
  })

  it('discards the old A page error when B arrives inactive, then reads a legal A on returning', async () => {
    let request = 0
    const client = clientRenderer(true, async (url: string) => {
      request += 1
      if (request === 1) return { ok: false, status: 409, json: async () => ({ code: 'directory-changed', error: 'Directory changed' }) }
      return pageReply(url, eventFixture().slice(0, 8), 8, null)
    })
    const props = { directory: fixture(), namespace: 'dsh:project:test', active: true, openEvent: vi.fn(), onDirectoryChanged: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '重新读取目录')).toHaveLength(1)
    props.active = false
    props.directory = { ...fixture(), revision: 'revision-B' }
    client.render(client.TopicDirectory, props)
    props.directory = fixture()
    client.render(client.TopicDirectory, props)
    expect(request).toBe(1)
    props.active = true
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '重新读取事件')).toHaveLength(0)
    expect(buttons(tree, '重新读取目录')).toHaveLength(0)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(8)
    expect(request).toBe(2)
  })

  it('keeps an old conflicted snapshot blocked, then recovers from a fresh snapshot with the same revision', async () => {
    let request = 0
    const client = clientRenderer(true, async (url: string) => {
      request += 1
      if (request === 1) return { ok: false, status: 409, json: async () => ({ code: 'directory-changed', error: 'Directory changed' }) }
      return pageReply(url, eventFixture().slice(0, 8), 8, null)
    })
    const directory = fixture()
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn(), onDirectoryChanged: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '重新读取目录')).toHaveLength(1)
    expect(find(tree, (node) => node.type === 'pre')).toHaveLength(0)
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(request).toBe(1)
    expect(buttons(tree, '重新读取目录')).toHaveLength(1)
    props.directory = structuredClone(directory)
    client.render(client.TopicDirectory, props)
    // The new snapshot clears the block; the following render starts a new
    // page request rather than reusing the first A response/error.
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '重新读取目录')).toHaveLength(0)
    expect(buttons(tree, '重新读取事件')).toHaveLength(0)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(8)
    buttons(tree, 'AI 会看到的目录↗')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.type === 'pre')).toHaveLength(1)
    expect(request).toBe(2)
  })

  it('restores directory scroll only on returning to the same workspace and clears it on other navigation', () => {
    const { directoryScrollAction } = clientRenderer()
    const saved = { namespace: 'dsh:project:old', top: 740 }
    expect(directoryScrollAction(saved, 'long', saved.namespace, 'event')).toBe('detail')
    expect(directoryScrollAction(saved, 'long', saved.namespace, 'root')).toBe('restore')
    for (const section of ['short', 'profile', 'more']) expect(directoryScrollAction(saved, section, saved.namespace, 'root')).toBe('clear')
    expect(directoryScrollAction(saved, 'long', 'dsh:project:new', 'root')).toBe('clear')
    expect(directoryScrollAction(saved, 'long', saved.namespace, 'settings')).toBe('clear')
    expect(directoryScrollAction(null, 'long', saved.namespace, 'root')).toBe('none')
  })

  it('does not render another workspace directory while its new dashboard request is pending', () => {
    const client = clientRenderer()
    const oldNamespace = 'dsh:project:old'
    const namespace = 'dsh:project:new'
    const directory = fixture()
    const data = { events: [], graph: { nodes: [], edges: [] }, blocks: [], openBlock: null, conversations: [], activeThreadId: null, audit: [], topicDirectory: directory, pagination: {} }
    const overview = { namespaces: [{ namespace: oldNamespace }, { namespace }] }
    const props = { useWorkspaces: (select: any) => select({ items: [] }), useSessions: (select: any) => select({ byId: {} }) }
    // These are MemoryPage's ordinary state/ref slots, before any effects run.
    client.seedHooks({ 0: overview, 1: namespace, 5: 'long', 8: data, 11: false, 20: { current: oldNamespace } })
    let tree = client.render(client.MemoryPage, props)
    expect(find(tree, (node) => node.visible && node.props['data-testid'] === 'stratagate-topic-directory')).toHaveLength(0)
    expect(find(tree, (node) => node.visible && node.props.className === 'sg-skeleton')).not.toHaveLength(0)
    const newDirectory = fixture()
    newDirectory.topics[0]!.title = '新工作区主题'
    client.seedHooks({ 0: overview, 1: namespace, 5: 'long', 8: { ...data, topicDirectory: newDirectory }, 11: false, 20: { current: namespace } })
    tree = client.render(client.MemoryPage, props)
    expect(find(tree, (node) => node.visible && node.props['data-testid'] === 'stratagate-topic-directory')).toHaveLength(1)
    expect(buttons(tree, '第一章新工作区主题›')).toHaveLength(1)
  })

  it('opens each overview memory layer from the real page and shows count units', () => {
    const client = clientRenderer()
    const namespace = 'dsh:project:test'
    const overview = { namespaces: [{ namespace, memoryOverview: {
      windowDays: 7, heatmapDays: 28, answeredLast7Days: 6, lastRecall: null,
      heatmap: [{ day: '2026-11-08', answers: 0 }],
      layers: {
        profile: { characters: 1234, updatedAt: '2026-11-08T04:00:00.000Z' },
        directory: { chapters: 4, updatedAt: '2026-11-07T04:00:00.000Z' },
        session: { blocks: 14, updatedAt: '2026-11-06T04:00:00.000Z' },
        shortTerm: { enabled: true, items: 9, updatedAt: '2026-11-05T04:00:00.000Z' },
        longTerm: { events: 58, answers: 0, updatedAt: '2026-11-04T04:00:00.000Z' },
      },
    } }] }
    const data = { events: [], graph: { nodes: [], edges: [] }, blocks: [], openBlock: null, conversations: [], activeThreadId: null, audit: [], topicDirectory: fixture(), pagination: {} }
    const props = { useWorkspaces: (select: any) => select({ items: [] }), useSessions: (select: any) => select({ byId: {} }) }
    // MemoryPage's ordinary slots: overview, namespace, section, data, error.
    client.seedHooks({ 0: overview, 1: namespace, 5: 'overview', 8: data, 11: false, 20: { current: namespace } })
    let tree = client.render(client.MemoryPage, props)
    const layer = (key: string) => find(tree, (node) => node.visible && node.props['data-testid'] === 'overview-layer-' + key)[0]!
    expect(find(tree, (node) => node.visible && /^overview-layer-/.test(String(node.props['data-testid'] || '')))).toHaveLength(5)
    expect(layer('long').type).toBe('button')
    expect(layer('long').text).toContain('58个事件')
    expect(layer('profile').text).toContain('1,234字')

    layer('long').props.onClick()
    tree = client.render(client.MemoryPage, props)
    expect(buttons(tree, '长期记忆')[0]!.props['aria-current']).toBe('page')
    expect(buttons(tree, '目录').length).toBeGreaterThan(0)

    // 回到总览，再点另一层确认复用的是现有切换逻辑。
    buttons(tree, '总览')[0]!.props.onClick()
    tree = client.render(client.MemoryPage, props)
    layer('short').props.onClick()
    tree = client.render(client.MemoryPage, props)
    expect(buttons(tree, '短期记忆')[0]!.props['aria-current']).toBe('page')
    expect(find(tree, (node) => node.visible && node.props['data-testid'] === 'stratagate-overview')).toHaveLength(0)
  })

  it('shows a labeled graph switch in the plus menu and opens the graph tab from it', () => {
    const client = clientRenderer()
    const props = { events: [], eventPage: { total: 0, offset: 0, limit: 40 }, graph: { nodes: [], edges: [] }, project: '当前工作区', query: '', setQuery: vi.fn(), openEvent: vi.fn(), namespace: 'dsh:project:test', topicDirectory: fixture(), graphSettings: { enabled: false } }
    let tree = client.render(client.LongTermPage, props)
    expect(find(tree, (node) => node.props.role === 'switch')).toHaveLength(0)
    buttons(tree).filter((node) => node.props['aria-label'] === '知识图谱设置')[0]!.props.onClick()
    tree = client.render(client.LongTermPage, props)
    const toggle = find(tree, (node) => node.props.role === 'switch')[0]!
    expect(toggle.props['aria-checked']).toBe(false)
    expect(tree.text).toContain('显示知识图谱')
    expect(tree.text).toContain('默认关闭，打开后可查看已有图谱')
    expect(buttons(tree, '打开知识图谱 →')).toHaveLength(0)
  })

  it('consumes a graph navigation request once and accepts another request for the same node', () => {
    const client = clientRenderer(true)
    const props = { events: [], eventPage: { total: 0, offset: 0, limit: 40 }, graph: { nodes: [{ id: 'node-1', name: '记忆架构', type: 'concept', status: 'active', sourceEventIds: [] }], edges: [], clusters: [] }, project: '当前工作区', query: '', setQuery: vi.fn(), openEvent: vi.fn(), namespace: 'dsh:project:test', topicDirectory: fixture(), focusNodeId: 'node-1', onFocusHandled: vi.fn() }
    props.onFocusHandled.mockImplementation(() => { props.focusNodeId = '' })
    client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    let tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '知识图谱')[0]!.props['aria-current']).toBe('page')
    expect(props.onFocusHandled).toHaveBeenCalledTimes(1)
    buttons(tree, '目录')[0]!.props.onClick()
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    props.graph.nodes = [...props.graph.nodes]
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '目录')[0]!.props['aria-current']).toBe('page')
    expect(props.onFocusHandled).toHaveBeenCalledTimes(1)
    props.focusNodeId = 'node-1'
    client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '知识图谱')[0]!.props['aria-current']).toBe('page')
    expect(props.onFocusHandled).toHaveBeenCalledTimes(2)
  })

  it('defaults LongTermPage to the directory while preserving graph and timeline navigation', () => {
    const client = clientRenderer()
    const props = { events: [], eventPage: { total: 0, offset: 0, limit: 40 }, graph: { nodes: [], edges: [], clusters: [] }, project: '当前工作区', query: '', setQuery: vi.fn(), openEvent: vi.fn(), namespace: 'dsh:project:test', topicDirectory: fixture() }
    let tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    const nav = find(tree, (node) => node.props['aria-label'] === '长期记忆视角')[0]!
    expect(buttons(nav).filter((node) => node.props.className !== 'sg-graph-menu-trigger').map(({ text }) => text))
      .toEqual(['目录', '知识图谱', '时间线'])
    expect(buttons(nav).filter((node) => node.props['aria-label'] === '知识图谱设置')).toHaveLength(1)
    expect(buttons(nav, '目录')[0]!.props['aria-current']).toBe('page')
    expect(find(tree, (node) => node.visible && node.props.className === 'sg-long-toolbar')).toHaveLength(0)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    buttons(tree, '知识图谱')[0]!.props.onClick()
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '知识图谱')[0]!.props['aria-current']).toBe('page')
    expect(find(tree, (node) => node.visible && node.props.className === 'sg-long-toolbar')).toHaveLength(1)
    buttons(tree, '时间线')[0]!.props.onClick()
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '时间线')[0]!.props['aria-current']).toBe('page')
    expect(buttons(tree, '下一页')).toHaveLength(1)
    buttons(tree, '目录')[0]!.props.onClick()
    tree = client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
    expect(buttons(tree, '1.1发展脉络›')[0]!.props['aria-expanded']).toBe(true)
  })

  describe('filtered graph relation counts', () => {
    const node = (id: string, type = 'person', status = 'active') => ({ id, name: id, type, status, tags: [], sourceEventIds: [] })
    const edge = (fromNodeId: string, toNodeId: string, status = 'active') => ({ id: fromNodeId + '-' + toNodeId + '-' + status, fromNodeId, toNodeId, status })
    const graphView = (nodes: any[], edges: any[], query = '') => {
      const client = clientRenderer()
      const props = { events: [], eventPage: { total: 0, offset: 0, limit: 40 }, graph: { nodes, edges, clusters: [] }, project: '当前工作区', query, setQuery: vi.fn(), openEvent: vi.fn(), namespace: 'dsh:project:test', topicDirectory: fixture() }
      buttons(client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } }), '知识图谱')[0]!.props.onClick()
      const render = () => client.render(client.LongTermPage, { ...props, graphSettings: { enabled: true } })
      const count = () => find(render(), (item) => item.props.className === 'sg-toolbar-count')[0]!.text
      return { render, count }
    }

    it('uses the searched node set for relation totals, including empty results', () => {
      const nodes = Array.from({ length: 200 }, (_, index) => node('人物' + index))
      const edges = nodes.slice(1).map((item, index) => edge(nodes[index]!.id, item.id))
      expect(graphView(nodes, edges, '人物0').count()).toBe('1 个节点 · 0 条关系')
      expect(graphView(nodes, edges, '没有匹配的节点').count()).toBe('0 个节点 · 0 条关系')
    })

    it('excludes relations crossing the selected node type and restores them when cleared', () => {
      const graph = graphView([node('人物甲'), node('人物乙'), node('工具', 'tool')], [edge('人物甲', '人物乙'), edge('人物甲', '工具'), edge('工具', '人物乙')])
      expect(graph.count()).toBe('3 个节点 · 3 条关系')
      buttons(graph.render(), '筛选 ▾')[0]!.props.onClick()
      find(graph.render(), (item) => item.props['aria-label'] === '节点类型')[0]!.props.onChange({ target: { value: 'person' } })
      expect(graph.count()).toBe('2 个节点 · 1 条关系')
      find(graph.render(), (item) => item.props['aria-label'] === '节点类型')[0]!.props.onChange({ target: { value: '' } })
      expect(graph.count()).toBe('3 个节点 · 3 条关系')
    })

    it('excludes archived endpoints, dangling endpoints and inactive relations', () => {
      const graph = graphView([node('人物甲'), node('人物乙'), node('已归档', 'person', 'archived')], [edge('人物甲', '人物乙'), edge('人物甲', '已归档'), edge('已归档', '人物乙'), edge('人物甲', '不存在'), edge('人物甲', '人物乙', 'archived')])
      expect(graph.count()).toBe('2 个节点 · 1 条关系')
    })

    it('keeps filtered totals before and after increasing the display limit', () => {
      const nodes = Array.from({ length: 200 }, (_, index) => node('人物' + index))
      const edges = nodes.slice(1).map((item, index) => edge(nodes[index]!.id, item.id))
      const graph = graphView(nodes, edges)
      expect(graph.count()).toMatch(/^100 \/ 200 个节点 · \d+ \/ 199 条关系$/)
      buttons(graph.render(), '再显示 100 个')[0]!.props.onClick()
      expect(graph.count()).toBe('200 个节点 · 199 条关系')
    })
  })

  it('renders chapters and sections; opening eight-event section reads only that page and shows .0 through .8', async () => {
    const client = clientRenderer(true)
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree).map((node) => node.text.replace(/\d+\s*条→?(?=›$)/, ''))).toContain('第一章记忆架构›')
    expect(buttons(tree).map((node) => node.text.replace(/\d+\s*条→?(?=›$)/, ''))).toContain('第二章求职与实习›')
    expect(find(tree, (node) => node.props.className === 'sg-topic-chapter')).toHaveLength(2)
    expect(buttons(tree, '1.1发展脉络›')).toHaveLength(1)
    expect(buttons(tree, '1.2关键设计决策›')).toHaveLength(1)
    expect(buttons(tree, '2.1主题范围›')).toHaveLength(1)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(0)
    expect(client.fetch).toHaveBeenCalledTimes(0)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    const first = find(tree, (node) => node.props['data-topic-id'] === 'topic-a')[0]!
    expect(buttons(first, '1.1.0总览›')[0]!.props['aria-expanded']).toBe(true)
    expect(find(first, (node) => node.visible && node.props.className === 'sg-topic-overview-text')[0]!.text).toBe('八条事件的完整发展脉络')
    const rows = buttons(first).filter((node) => node.props['data-topic-event-id'])
    expect(rows).toHaveLength(8)
    expect(rows[0]!.text).toBe('1.1.1历史事件 1↗')
    expect(rows.at(-1)!.text).toBe('1.1.8历史事件 8↗')
    expect(buttons(first, '还有 3 条事件 · 展开全部')).toHaveLength(0)
    expect(client.fetch).toHaveBeenCalledTimes(1)
    expect(new URL(client.fetch.mock.calls[0]![0], 'http://localhost').searchParams.get('sectionKey')).toBe(memoryTopicSectionKey('发展脉络'))
  })

  it('renders one .0 with two independent paragraphs and pages their unique Event union', async () => {
    const client = clientRenderer(true)
    const directory = fixture()
    const chapter = directory.topics[0]!
    chapter.overview = [
      { kind: 'history', title: '界面与交互', text: '早期界面设计', sourceEventIds: eventFixture().slice(0, 8).map(({ id }) => id) },
      { kind: 'decision', title: '界面与交互', text: '后续界面决定', sourceEventIds: eventFixture().slice(7, 15).map(({ id }) => id) },
    ]
    chapter.sourceEventIds = eventFixture().slice(0, 15).map(({ id }) => id)
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '1.1界面与交互›')).toHaveLength(1)
    expect(client.fetch).toHaveBeenCalledTimes(0)
    buttons(tree, '1.1界面与交互›')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(buttons(tree, '1.1.0总览›')).toHaveLength(1)
    expect(find(tree, (node) => node.visible && node.props.className === 'sg-topic-overview-text').map(({ text }) => text)).toEqual(['早期界面设计', '后续界面决定'])
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    buttons(tree, '还有 6 条事件 · 展开全部')[0]!.props.onClick()
    client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    const rows = buttons(tree).filter((node) => node.props['data-topic-event-id'])
    expect(rows.map((node) => node.props['data-topic-event-id'])).toEqual(chapter.sourceEventIds)
    expect(rows.at(-1)!.text).toBe('1.1.15历史事件 15↗')
    expect(client.fetch.mock.calls.map((call: any[]) => new URL(call[0], 'http://localhost').searchParams.get('offset'))).toEqual(['0', '9'])
  })

  it('limits a large section to .0 + nine events, pages the rest only on request, and reuses its cache and Event callback', async () => {
    const client = clientRenderer(true)
    const openEvent = vi.fn()
    const props = { directory: fixture(), namespace: 'dsh:project:test', openEvent }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.2关键设计决策›')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    let section = find(tree, (node) => node.props['data-section-index'] === '2')[0]!
    expect(buttons(section).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    expect(buttons(section, '1.2.0总览›')[0]!.props['aria-expanded']).toBe(true)
    buttons(section, '还有 3 条事件 · 展开全部')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    section = find(tree, (node) => node.props['data-section-index'] === '2')[0]!
    expect(buttons(section).filter((node) => node.props['data-topic-event-id'])).toHaveLength(12)
    const last = buttons(section).filter((node) => node.props['data-topic-event-id']).at(-1)!
    expect(last.text).toBe('1.2.12历史事件 20↗')
    const trigger = { getAttribute: () => 'event-20' }
    last.props.onClick({ currentTarget: trigger })
    expect(openEvent).toHaveBeenCalledWith(eventFixture()[19]!, trigger)
    buttons(section, '收起多余事件')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    section = find(tree, (node) => node.props['data-section-index'] === '2')[0]!
    expect(buttons(section).filter((node) => node.props['data-topic-event-id'])).toHaveLength(9)
    expect(client.fetch).toHaveBeenCalledTimes(2)
    expect(client.fetch.mock.calls.map((call: any[]) => new URL(String(call[0]), 'http://localhost').searchParams.get('offset'))).toEqual(['0', '9'])
    buttons(section, '还有 3 条事件 · 展开全部')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    expect(client.fetch).toHaveBeenCalledTimes(2)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(12)
  })

  it('preserves section and overview state across topic refresh and stable section identity', () => {
    const client = clientRenderer()
    const props = { directory: fixture(), openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1发展脉络›')[0]!.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    buttons(tree, '1.1.0总览›')[0]!.props.onClick()
    const updated = { directory: structuredClone(props.directory) }
    updated.directory.topics[0]!.overview[0]!.text = '刷新后的脉络'
    updated.directory.topics[0]!.overview[0]!.sourceEventIds.push('event-26')
    tree = client.render(client.TopicDirectory, { ...props, directory: updated.directory })
    expect(buttons(tree, '1.1发展脉络›')[0]!.props['aria-expanded']).toBe(true)
    expect(buttons(tree, '1.1.0总览›')[0]!.props['aria-expanded']).toBe(false)
    const oldParts = client.topicSections({ sections: memoryTopicSectionNavigation(props.directory.topics[0]! as any) })
    const newParts = client.topicSections({ sections: memoryTopicSectionNavigation(updated.directory.topics[0]! as any) })
    expect(oldParts.map((part: any) => part.uiKey)).toEqual(newParts.map((part: any) => part.uiKey))
  })

  it.each(['pending', 'running'])('shows temporary bootstrap progress for %s', (status) => {
    const client = clientRenderer()
    const directory = fixture()
    directory.bootstrap = { ...directory.bootstrap, status, total: 61, completed: 24 }
    const tree = client.render(client.TopicDirectory, { directory, openEvent: vi.fn() })
    expect(tree.text).toContain('正在构建历史主题目录 · 已处理 24 / 61 条事件')
    expect(tree.text).not.toMatch(/原始记忆仍然保留|重新归类这/)
  })

  it.each(['running', 'failed'])('shows outstanding chapter relations and retry warnings for %s', (status) => {
    const client = clientRenderer(), directory = fixture();
    directory.bootstrap = { ...directory.bootstrap, status, total: 1, completed: 0, failedEvents: 1,
      sectionBackfill: { pendingRelations: status === 'running' ? 2 : 1, failedRelations: 1 },
      failures: [{ jobId: 'failed-a', eventCount: 1, attempts: 3 }],
    } as any;
    const tree = client.render(client.TopicDirectory, { directory, openEvent: vi.fn() });
    expect(tree.text).toContain(status === 'running' ? '正在构建历史主题目录 · 已处理 0 / 1 条事件' : '待归类');
    expect(tree.text).not.toMatch(/失败批次|重新归类这|尝试.*次|整理完成|部分记忆尚未归入主题或小节/);
    expect(buttons(tree, '重新归类这 1 条')).toHaveLength(0);
  });

  it.each(['pending', 'running', 'failed', 'completed'])('shows truthful 74/86 recovery progress for %s', (status) => {
    const client = clientRenderer(), directory = fixture();
    const failed = status === 'failed';
    directory.bootstrap = { status, total: 86, completed: status === 'completed' ? 86 : 74, failedEvents: failed ? 12 : 0,
      failures: failed ? [{ jobId: 'failed-recovery', eventCount: 12, attempts: 3, lastError: 'validation-failed: overview.text is empty' }] : [] } as any;
    const tree = client.render(client.TopicDirectory, { directory, openEvent: vi.fn() });
    // A failed/completed background pass no longer leaves a standing notice;
    // unclassified memory is represented by the actionable pending section.
    expect(tree.text).not.toContain('部分记忆尚未归入主题或小节。');
    if (failed) {
      expect(tree.text).not.toContain('validation-failed');
      expect(buttons(tree, '重新归类这 12 条')).toHaveLength(0);
      expect(tree.text).toContain('待归类');
    } else if (status === 'completed') {
      expect(tree.text).toContain('待归类');
    } else expect(tree.text).toContain('正在构建历史主题目录 · 已处理 74 / 86 条事件');
  });

  it('shows the pending section only when unclassified memory exists and never on a bare bootstrap failure', () => {
    const client = clientRenderer(true)
    const directory = fixture()
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(tree.text).toContain('待归类')
    expect(tree.text).not.toContain('部分记忆尚未归入主题或小节。')
    directory.pending.total = 0
    directory.topics = []
    tree = client.render(client.TopicDirectory, props)
    expect(tree.text).not.toContain('待归类')
    expect(tree.text).not.toContain('部分记忆尚未归入主题或小节。')
    directory.topics = fixture().topics
    directory.bootstrap = { ...directory.bootstrap, sectionBackfill: { pendingRelations: 1, failedRelations: 1 } } as any
    tree = client.render(client.TopicDirectory, props)
    // Section backfill is not user-facing unclassified memory; no standing
    // notice and no pending section when there are no pending events.
    expect(tree.text).not.toContain('待归类')
    expect(tree.text).not.toContain('部分记忆尚未归入主题或小节。')
    expect(client.fetch).not.toHaveBeenCalled()
  })

  it('keeps pending events visible without embedding workspace-wide Dreaming controls', () => {
    const client = clientRenderer()
    const directory = fixture()
    directory.pending.total = 2
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn(), onDirectoryChanged: vi.fn() }
    const tree = client.render(client.TopicDirectory, props)
    expect(tree.text).toContain('待归类')
    expect(tree.text).toContain('2 条')
    expect(buttons(tree, '启动 Dreaming')).toHaveLength(0)
  })

  it('hides overview-only empty sections and keeps nonempty sections complete without show-all actions', async () => {
    for (const count of [0, 1, 9]) {
      const client = clientRenderer(true)
      const directory = fixture()
      directory.topics = [directory.topics[0]!]
      directory.topics[0]!.overview = [{ kind: 'scope', text: '总览', sourceEventIds: eventFixture().slice(0, count).map(({ id }) => id) }]
      directory.topics[0]!.sourceEventIds = directory.topics[0]!.overview[0]!.sourceEventIds
      const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
      let tree = client.render(client.TopicDirectory, props)
      if (count === 0) {
        expect(buttons(tree, '1.1主题范围›')).toHaveLength(0)
        expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(0)
        expect(client.fetch).not.toHaveBeenCalled()
        continue
      }
      buttons(tree, '1.1主题范围›')[0]!.props.onClick()
      tree = client.render(client.TopicDirectory, props)
      await client.flush()
      tree = client.render(client.TopicDirectory, props)
      expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(count)
      expect(buttons(tree, '1.1.0总览›')).toHaveLength(1)
      expect(buttons(tree).filter((node) => node.props.className === 'sg-topic-show-all')).toHaveLength(0)
      expect(client.fetch).toHaveBeenCalledTimes(1)
    }
  })

  it('does not trap wheel scroll chaining on the open book section pane', () => {
    const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
    const rule = source.match(/\.sg-topic-directory\s+\.sg-directory-fold\.open>\.sg-directory-fold-inner>\.sg-topic-section-body\{[^}]+\}/)?.[0]
    expect(rule).toBeTruthy()
    expect(rule).toContain('overflow:auto')
    expect(rule).not.toContain('overscroll-behavior:contain')
  })

  it('falls back to a readable title when a chapter title is empty', () => {
    const client = clientRenderer()
    const directory = fixture()
    directory.topics[0]!.title = '   '
    const tree = client.render(client.TopicDirectory, { directory, namespace: 'dsh:project:test', openEvent: vi.fn() })
    const chapterToggle = find(tree, (node) => node.props.className === 'sg-topic-chapter-toggle')[0]!
    expect(chapterToggle.text).toContain('未命名主题')
    expect(chapterToggle.props.title).toBe('未命名主题')
    expect(chapterToggle.props['aria-label']).toBe('第一章 未命名主题')
  })

  it('renders the initial section preview without prefetching and opens events on CTA click', async () => {
    const client = clientRenderer(true)
    const directory = fixture()
    const props = { directory, namespace: 'dsh:project:test', openEvent: vi.fn() }
    let tree = client.render(client.TopicDirectory, props)
    expect(client.fetch).not.toHaveBeenCalled()
    const preview = find(tree, (node) => node.props.className === 'sg-book-preview')
    expect(preview).toHaveLength(1)
    const openBtn = find(tree, (node) => node.props.className === 'sg-reader-open-btn')[0]!
    expect(openBtn.text).toContain('翻看本节 8 条事件')
    openBtn.props.onClick()
    tree = client.render(client.TopicDirectory, props)
    await client.flush()
    tree = client.render(client.TopicDirectory, props)
    expect(find(tree, (node) => node.props.className === 'sg-book-preview')).toHaveLength(0)
    expect(buttons(tree).filter((node) => node.props['data-topic-event-id'])).toHaveLength(8)
    expect(client.fetch).toHaveBeenCalledTimes(1)
  })

  it('defines moss design tokens for the long-term memory cards', () => {
    const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
    expect(source).toContain('--sg-moss-deep:')
    expect(source).toContain('--sg-moss-soft:')
  })

  it('renders MD bookshelf with inline citation popover, timeline search jump, warehouse card, and Dreaming schedule tooltip', async () => {
    const client = clientRenderer(true)
    const openEvent = vi.fn()
    const setQuery = vi.fn()
    const directory = {
      navigationOnly: true,
      revision: 'a'.repeat(64),
      context: '[StrataGate 长期记忆地图]\n\n# StrataGate 架构\n## 目录地图改造\n彻底停用旧版 topicProjector [evt_abc12345]。',
      directoryMd: {
        exists: true,
        migratedFromLegacy: false,
        raw: '# StrataGate 架构\n\n## 目录地图改造\n彻底停用旧版 topicProjector [evt_abc12345]。\n',
        chapters: [{
          id: 'md-ch:1',
          title: 'StrataGate 架构',
          description: '核心记忆架构演进',
          citationCount: 1,
          sections: [{
            key: 'md-sec:1',
            title: '目录地图改造',
            citationCount: 1,
            blocks: [{
              kind: 'paragraph',
              rawText: '彻底停用旧版 topicProjector [evt_abc12345]。',
              displayText: '彻底停用旧版 topicProjector [[cite:1:evt_abc12345_full]]。',
              citations: [{
                index: 1,
                rawRef: 'evt_abc12345',
                eventId: 'evt_abc12345_full',
                title: '停用旧版 topicProjector 转向 directory.md',
                summary: '由 Dreaming 维护单一 Markdown 地图，主会话预算提升至 2,000 tokens。',
                createdAt: '2026-12-22T10:00:00.000Z',
                updatedAt: '2026-12-22T10:00:00.000Z',
                status: 'active',
              }],
            }],
            citations: [{
              index: 1,
              rawRef: 'evt_abc12345',
              eventId: 'evt_abc12345_full',
              title: '停用旧版 topicProjector 转向 directory.md',
              summary: '由 Dreaming 维护单一 Markdown 地图，主会话预算提升至 2,000 tokens。',
              createdAt: '2026-12-22T10:00:00.000Z',
              updatedAt: '2026-12-22T10:00:00.000Z',
              status: 'active',
            }],
          }],
        }],
        estimatedTokens: 420,
        targetBudget: 2000,
        overBudget: false,
        needsReview: false,
        hiddenBlockCount: 0,
        staleRefs: [],
        filePath: 'C:\\memory\\topics\\ns-abc\\directory.md',
        updatedAt: '2026-12-22T12:00:00.000Z',
        hasBackup: true,
        backups: [{ id: 'bk_1', createdAt: '2026-12-22T11:00:00.000Z', reason: 'dreaming', size: 120, version: 'v1' }],
        version: 'v2',
      },
      warehouse: {
        total: 4,
        preview: [
          { id: 'evt_wh1', title: '新入库事件一', createdAt: '2026-12-22T14:00:00.000Z', updatedAt: '2026-12-22T14:00:00.000Z', status: 'active' },
          { id: 'evt_wh2', title: '新入库事件二', createdAt: '2026-12-22T13:00:00.000Z', updatedAt: '2026-12-22T13:00:00.000Z', status: 'active' },
        ],
      },
      dreamingSchedule: {
        autoEnabled: true,
        workspaceAutoEnabled: true,
        budgetExceeded: false,
        cooldownMs: 86_400_000,
        cooldownRemainingMs: 6 * 3_600_000 + 18 * 60_000,
        idleThresholdMs: 1_800_000,
        idleRemainingMs: 1_200_000,
        hasActiveSession: false,
        lastAutoDreamingAt: '2026-12-21T18:00:00.000Z',
        lastDreamingUpdatedAt: '2026-12-21T18:00:00.000Z',
        nextAutoAt: '2026-12-22T18:00:00.000Z',
        warehouseCount: 4,
        hasChanges: true,
        readyNow: false,
        statusCode: 'cooldown',
        statusText: '距离下一次 24h 自动周期还需冷却',
      },
      topics: [],
      pending: { total: 4 },
      bootstrap: null,
      dreaming: null,
    }

    const props = {
      events: [],
      eventPage: { total: 0, offset: 0, limit: 40 },
      graph: { nodes: [], edges: [], clusters: [] },
      graphSettings: { enabled: false, noticeSeen: true },
      project: 'StrataGate',
      query: '',
      setQuery,
      openEvent,
      namespace: 'dsh:project:test',
      topicDirectory: directory,
      onDirectoryChanged: vi.fn(),
      active: true,
    }
    let tree = client.render(client.LongTermPage, props)
    // Level 1: Hardcover White Open Book TOC + Illustrated Physical Pipeline (3D Crate + Moon Orb)
    expect(find(tree, (n) => n.props['data-testid'] === 'stratagate-md-bookshelf')).toHaveLength(1)
    expect(find(tree, (n) => n.props['data-testid'] === 'md-toc-page')).toHaveLength(1)
    const meter = find(tree, (n) => n.props['data-testid'] === 'md-token-meter')[0]!
    expect(meter.text).toContain('420 / 2k')
    expect(String(meter.props['aria-label'] || '')).toContain('420 / 2,000 tokens')
    const warehouseCard = find(tree, (n) => n.props['data-testid'] === 'stratagate-warehouse-card')[0]!
    expect(find(warehouseCard, (n) => n.props['data-testid'] === 'warehouse-count-pin')[0]!.text).toBe('4')
    const slips = find(warehouseCard, (n) => n.props['data-testid'] === 'warehouse-slip')
    expect(slips).toHaveLength(2)
    expect(slips[0]!.text).toContain('新入库事件一')
    expect(slips[1]!.text).toContain('新入库事件二')
    const tooltip = find(tree, (n) => n.props['data-testid'] === 'dreaming-schedule-tooltip')[0]!
    expect(tooltip.text).toContain('24h 自动冷却')
    expect(tooltip.text).toContain('还剩 6 小时 18 分')
    expect(tooltip.text).toContain('空闲满 30 分钟')
    const wakeBtn = find(tree, (n) => n.props['data-testid'] === 'dreaming-wake-btn')[0]!
    expect(wakeBtn.props['aria-label']).toBe('立刻叫醒整理')

    // Verify TOC header omits confusing "1 · 1" count string and title rows use original inline "N 条" pill badges instead of dotted page numbers
    const leftLeaf = find(tree, (n) => n.props['data-testid'] === 'md-toc-left-leaf')[0]!
    expect(leftLeaf.text).not.toContain('1 · 1')
    expect(find(leftLeaf, (n) => String(n.props.className || '').includes('sg-md-sec-dots'))).toHaveLength(0)
    expect(find(leftLeaf, (n) => String(n.props.className || '').includes('sg-md-sec-cnt'))).toHaveLength(0)
    const badges = find(leftLeaf, (n) => String(n.props.className || '').includes('sg-md-toc-badge'))
    expect(badges.length).toBeGreaterThan(0)
    expect(badges[0]!.text).toContain('条')
    expect(find(leftLeaf, (n) => String(n.props.className || '').includes('sg-md-sec-arrow')).length).toBeGreaterThan(0)

    // Verify "撤销上次修改" requires confirmation dialog & sends explicit snapshotId
    const revertBtn = find(tree, (n) => n.props['data-testid'] === 'revert-directory-md-btn')[0]!
    client.fetch.mockClear()
    revertBtn.props.onClick()
    tree = client.render(client.LongTermPage, props)
    expect(client.fetch).not.toHaveBeenCalled()
    const dialog = find(tree, (n) => n.props['data-testid'] === 'md-revert-dialog')[0]!
    expect(dialog.text).toContain('确认恢复 directory.md 历史快照？')
    const snapOptions = find(dialog, (n) => n.props['data-testid'] === 'md-revert-snap-option')
    expect(snapOptions).toHaveLength(1)
    expect(snapOptions[0]!.props['data-snapshot-id']).toBe('bk_1')

    const confirmBtn = find(dialog, (n) => n.props['data-testid'] === 'md-revert-confirm-btn')[0]!
    await confirmBtn.props.onClick()
    expect(client.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = client.fetch.mock.calls[0]!
    expect(String(url)).toContain('/api/stratagate/topics/revert-md')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body || '{}'))).toEqual({ snapshotId: 'bk_1' })
    tree = client.render(client.LongTermPage, props)

    // Click TOC section -> opens Level 2 single-column chapter reader
    const tocSectionBtn = find(tree, (n) => n.props['data-testid'] === 'md-toc-section-btn')[0]!
    tocSectionBtn.props.onClick({ currentTarget: null })
    tree = client.render(client.LongTermPage, props)
    expect(find(tree, (n) => n.props['data-testid'] === 'md-chapter-reader')).toHaveLength(1)
    expect(find(tree, (n) => n.props['data-testid'] === 'md-back-to-toc-btn')[0]!.text).toContain('← 目录')

    // Click inline [1] citation badge -> opens sharp-pointer citation bubble right below the paragraph
    const badge = find(tree, (n) => n.props['data-testid'] === 'md-cite-badge')[0]!
    badge.props.onClick()
    tree = client.render(client.LongTermPage, props)
    const popover = find(tree, (n) => n.props['data-testid'] === 'md-citation-popover')[0]!
    expect(popover.text).toContain('停用旧版 topicProjector 转向 directory.md')

    // Click "时间线 →" -> switches to timeline & prefills section title query
    const jumpBtn = find(tree, (n) => n.props['data-testid'] === 'md-search-timeline-btn')[0]!
    jumpBtn.props.onClick()
    expect(setQuery).toHaveBeenCalledWith('目录地图改造')

    // Navigate back to TOC
    tree = client.render(client.LongTermPage, props)
    const backBtn = find(tree, (n) => n.props['data-testid'] === 'md-back-to-toc-btn')[0]
    if (backBtn) {
      backBtn.props.onClick()
      tree = client.render(client.LongTermPage, props)
      expect(find(tree, (n) => n.props['data-testid'] === 'md-toc-page')).toHaveLength(1)
    }
  })

  it('balances multi-chapter MD TOC across left and right pages and renders empty crate seal when warehouse is clear', () => {
    const client = clientRenderer(true)
    const makeChapter = (idx: number, sectionCount: number) => ({
      id: `md-ch:${idx}`,
      title: `第 ${idx} 章主题`,
      description: '',
      citationCount: sectionCount,
      sections: Array.from({ length: sectionCount }, (_, s) => ({
        key: `md-sec:${idx}-${s + 1}`,
        title: `小节 ${idx}.${s + 1}`,
        citationCount: 1,
        blocks: [],
        citations: [],
      })),
    })
    const directory = {
      navigationOnly: true,
      revision: 'b'.repeat(64),
      context: '[StrataGate 长期记忆地图]',
      directoryMd: {
        exists: true,
        migratedFromLegacy: false,
        raw: '# 多章目录',
        chapters: [
          makeChapter(1, 7),
          makeChapter(2, 3),
          makeChapter(3, 2),
          makeChapter(4, 2),
          makeChapter(5, 3),
          makeChapter(6, 2),
        ],
        estimatedTokens: 10600,
        targetBudget: 2000,
        overBudget: true,
        needsReview: false,
        hiddenBlockCount: 0,
        staleRefs: [],
        filePath: null,
        updatedAt: '2026-12-22T12:00:00.000Z',
        hasBackup: false,
        backups: [],
        version: 'v3',
      },
      warehouse: { total: 0, preview: [] },
      dreamingSchedule: null,
      topics: [],
      pending: { total: 0 },
      bootstrap: null,
      dreaming: null,
    }
    const tree = client.render(client.LongTermPage, {
      events: [],
      eventPage: { total: 0, offset: 0, limit: 40 },
      graph: { nodes: [], edges: [], clusters: [] },
      graphSettings: { enabled: false, noticeSeen: true },
      project: 'StrataGate',
      query: '',
      setQuery: vi.fn(),
      openEvent: vi.fn(),
      namespace: 'dsh:project:balanced',
      topicDirectory: directory,
      onDirectoryChanged: vi.fn(),
      active: true,
    })
    const leftLeaf = find(tree, (n) => n.props['data-testid'] === 'md-toc-left-leaf')[0]!
    const rightLeaf = find(tree, (n) => n.props['data-testid'] === 'md-toc-right-leaf')[0]!
    const leftChapters = find(leftLeaf, (n) => n.props['data-testid'] === 'md-toc-chapter-btn')
    const rightChapters = find(rightLeaf, (n) => n.props['data-testid'] === 'md-toc-chapter-btn')
    // Chapters 1-2 weigh (1.5+7)+(1.5+3)=13 vs Chapters 3-6 weigh (3.5+3.5+4.5+3.5)=15 -> balanced 2 vs 4!
    expect(leftChapters).toHaveLength(2)
    expect(rightChapters).toHaveLength(4)
    expect(find(tree, (n) => n.props['data-testid'] === 'md-token-meter')[0]!.text).toContain('10.6k / 2k')
    expect(find(tree, (n) => n.props['data-testid'] === 'warehouse-count-pin')[0]!.text).toBe('✓')
    expect(find(tree, (n) => n.props['data-testid'] === 'warehouse-empty-seal')).toHaveLength(1)
    expect(find(tree, (n) => n.props['data-testid'] === 'warehouse-slip')).toHaveLength(0)
  })
})
