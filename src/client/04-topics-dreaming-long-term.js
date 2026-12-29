    function chapterOrdinal(value) {
      const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
      if (value < 10) return digits[value]
      if (value < 100) return (value < 20 ? '' : digits[Math.floor(value / 10)]) + '十' + (value % 10 ? digits[value % 10] : '')
      return String(value)
    }

    // The server supplies canonical sections and their deduplicated counts.
    // Title identity stays stable as paragraphs and their sources accumulate.
    function topicSections(topic) {
      return (topic.sections || []).map((section) => ({ ...section, uiKey: section.key, uiTitle: section.title }))
    }

    function chapterTitle(topic) {
      const title = typeof topic?.title === 'string' ? topic.title.trim() : ''
      return title || '未命名主题'
    }

    function renderTopicInline(text) {
      const parts = []
      let key = 0
      for (const segment of String(text || '').split(/(`[^`\n]+`)/g)) {
        if (/^`[^`\n]+`$/.test(segment)) {
          parts.push(h('code', { key: key++ }, segment.slice(1, -1)))
        } else if (segment) {
          for (const piece of segment.split(/(\*\*[^*\n]+\*\*)/g)) {
            if (/^\*\*[^*\n]+\*\*$/.test(piece)) {
              const inner = piece.slice(2, -2).trim()
              if (inner) parts.push(h('strong', { key: key++ }, inner))
            } else if (piece) parts.push(piece)
          }
        }
      }
      return parts
    }

    function renderTopicProse(text) {
      const source = String(text || '')
      if (!source.trim()) return null
      const blocks = []
      let list = []
      let para = []
      const flushList = () => {
        if (!list.length) return
        blocks.push(h('ul', { key: 'ul-' + blocks.length, className: 'sg-topic-md-list' }, list))
        list = []
      }
      const flushPara = () => {
        if (!para.length) return
        const children = []
        para.forEach((line, idx) => {
          if (idx > 0) children.push(h('br', { key: 'br-' + idx }))
          children.push(...renderTopicInline(line))
        })
        blocks.push(h('p', { key: 'p-' + blocks.length }, children))
        para = []
      }
      for (const raw of source.split(/\r?\n/)) {
        const trimmed = raw.trim()
        if (!trimmed) { flushList(); flushPara(); continue }
        const bullet = trimmed.match(/^(?:[-*•])\s+(.*)$/)
        if (bullet) {
          flushPara()
          list.push(h('li', { key: list.length }, renderTopicInline(bullet[1])))
          continue
        }
        const heading = trimmed.match(/^#{1,4}\s+(.*)$/)
        if (heading) {
          flushList(); flushPara()
          blocks.push(h('p', { key: 'h-' + blocks.length, className: 'sg-topic-md-subhead' }, renderTopicInline(heading[1])))
          continue
        }
        flushList()
        para.push(trimmed)
      }
      flushList()
      flushPara()
      return blocks
    }

    function directoryScrollAction(saved, section, namespace, viewName) {
      if (!saved) return 'none'
      if (section !== 'long' || namespace !== saved.namespace) return 'clear'
      return viewName === 'root' ? 'restore' : viewName === 'event' ? 'detail' : 'clear'
    }

    function DirectoryFold({ open, id, children }) {
      const bodyRef = React.useRef(null)
      React.useEffect(() => {
        if (open) bodyRef.current?.removeAttribute('inert')
        else bodyRef.current?.setAttribute('inert', '')
      }, [open])
      return h('div', { id, ref: bodyRef, className: 'sg-directory-fold ' + (open ? 'open' : ''), 'aria-hidden': !open }, h('div', { className: 'sg-directory-fold-inner' }, children))
    }

    function TopicEventRow({ event, number, openEvent }) {
      return h('button', {
        type: 'button', className: 'sg-topic-event', 'data-topic-event-id': event.id,
        onClick: (click) => openEvent(event, click.currentTarget), title: event.title || event.summary || undefined,
      }, number ? h('span', { className: 'sg-directory-number' }, number) : h('span', { className: 'sg-topic-pending-mark', 'aria-hidden': 'true' }, '·'),
      h('span', { className: 'sg-topic-event-title' }, event.title || event.summary || '记忆事件'),
      // The date comes from the topic-events row itself; no guessed chronology.
      // The topic-events row supplies createdAt; render it as MM/DD via CSS so
      // the row's click target keeps its original accessible text.
      h('span', { className: 'sg-topic-event-date', 'data-event-date': eventDayKey(event.createdAt) || '', 'aria-hidden': 'true' }),
      h('span', { className: 'sg-topic-event-arrow', 'aria-hidden': 'true' }, '↗'))
    }

    function useTopicEventPages({ namespace, revision, topicId, sectionKey = '', total, active, wantAll, onDirectoryChanged }) {
      const key = JSON.stringify([namespace, revision, topicId, sectionKey])
      const empty = { key, epoch: 0, items: [], total, nextOffset: total ? 0 : null, loading: false, error: '' }
      const [state, setState] = React.useState(empty)
      const [retry, setRetry] = React.useState(0)
      const requestRef = React.useRef({ key, epoch: 0, generation: 0, controller: null })
      const changedRef = React.useRef(onDirectoryChanged)
      changedRef.current = onDirectoryChanged
      if (requestRef.current.key !== key) {
        requestRef.current.controller?.abort()
        requestRef.current = { key, epoch: requestRef.current.epoch + 1, generation: requestRef.current.generation + 1, controller: null }
      }
      // Old rows disappear in the same render as a workspace or revision change,
      // before a promise or a later effect can return its previous result.
      const epoch = requestRef.current.epoch
      const current = state.key === key && state.epoch === epoch ? state : { ...empty, epoch }
      React.useEffect(() => {
        if (!active || !revision || !total) return undefined
        if (current.error || (current.items.length && (!wantAll || current.nextOffset === null))) return undefined
        const controller = new AbortController()
        const generation = ++requestRef.current.generation
        requestRef.current.controller = controller
        const valid = () => !controller.signal.aborted && requestRef.current.key === key && requestRef.current.generation === generation
        let items = current.items
        let nextOffset = current.nextOffset ?? 0
        let pageTotal = current.total
        setState({ ...current, loading: true, error: '' })
        const read = async () => {
          do {
            const offset = nextOffset
            const page = await api('topic-events', { namespace, topicId, ...(sectionKey ? { sectionKey } : {}), offset, limit: 9, expectedRevision: revision }, { signal: controller.signal })
            if (!valid()) return
            if (page.revision !== revision || page.namespace !== namespace || page.topicId !== topicId || String(page.sectionKey || '') !== sectionKey) {
              const error = new Error('目录已更新')
              error.code = 'directory-changed'
              throw error
            }
            if (!Array.isArray(page.items) || page.items.length > 9 || Number(page.offset) !== offset || (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset))) throw new Error('事件分页响应无效')
            items = [...items, ...page.items]
            pageTotal = Number(page.total || 0)
            nextOffset = page.nextOffset
            setState({ key, epoch, items, total: pageTotal, nextOffset, loading: wantAll && nextOffset !== null, error: '' })
          } while (wantAll && nextOffset !== null && valid())
        }
        void read().catch((reason) => {
          if (!valid() || reason?.name === 'AbortError') return
          if (reason?.code === 'directory-changed' || reason?.status === 409 || reason?.status === 404) {
            setState({ key, epoch, items: [], total, nextOffset: 0, loading: false, error: '目录已有更新，正在读取最新目录。' })
            changedRef.current?.()
          } else setState({ key, epoch, items, total: pageTotal, nextOffset, loading: false, error: '暂时无法读取事件，请重试。' })
        })
        return () => {
          controller.abort()
          requestRef.current.generation += 1
          setState((previous) => previous.key === key && previous.epoch === epoch && previous.loading ? { ...previous, loading: false } : previous)
        }
      }, [key, active, wantAll, retry])
      return { ...current, items: revision ? (wantAll ? current.items : current.items.slice(0, 9)) : [], retry: () => { setState({ ...current, error: '' }); setRetry((value) => value + 1) } }
    }

    function TopicEventList({ namespace, revision, topicId, sectionKey = '', total, active, openEvent, numberPrefix, onDirectoryChanged, expandLabel, collapseLabel = '收起多余事件' }) {
      const [showAll, setShowAll] = React.useState(false)
      const page = useTopicEventPages({ namespace, revision, topicId, sectionKey, total, active, wantAll: showAll, onDirectoryChanged })
      return h('div', { className: 'sg-topic-event-list', 'data-topic-event-scope': topicId + ':' + sectionKey },
        page.items.map((event, index) => h(TopicEventRow, { key: event.id, event, number: numberPrefix ? numberPrefix + '.' + (index + 1) : undefined, openEvent })),
        page.loading ? h('p', { className: 'sg-topic-read-status', role: 'status' }, showAll ? '正在读取事件 · ' + page.items.length + ' / ' + page.total : '正在读取事件…') : null,
        page.error ? h('div', { className: 'sg-topic-read-error', role: 'alert' }, h('span', null, page.error), h('button', { type: 'button', onClick: page.retry }, '重新读取事件')) : null,
        page.total > 9 ? h('button', { type: 'button', className: 'sg-topic-show-all', disabled: !showAll && (page.loading || Boolean(page.error)), 'aria-expanded': showAll, onClick: () => setShowAll((value) => !value) }, showAll ? collapseLabel : '还有 ' + (page.total - 9) + ' 条事件 · ' + (expandLabel || '展开全部')) : null)
    }

    function TopicSection({ part, chapter, chapterName = '', index, topicId, namespace, revision, active, openEvent, onDirectoryChanged, open = false, onToggle }) {
      const [overviewOpen, setOverviewOpen] = React.useState(true)
      const sectionNumber = chapter + '.' + index
      const regionId = 'sg-topic-' + encodeURIComponent(topicId) + '-' + encodeURIComponent(part.uiKey)
      const sourceCount = Number(part.sourceEventCount || 0)
      const paragraphs = (part.paragraphs || []).map(paragraph => paragraph.text || '').filter(Boolean)
      return h('section', { className: 'sg-topic-section', 'data-section-index': String(index) },
        h('h3', { className: 'sg-topic-section-heading' }, h('button', { type: 'button', className: 'sg-topic-section-toggle' + (open ? ' cur' : ''), title: part.uiTitle, 'data-count': String(sourceCount), 'aria-expanded': open, 'aria-controls': regionId, onClick: () => onToggle?.(part.uiKey) },
          h('span', { className: 'sg-directory-number' }, sectionNumber), h('span', { className: 'sg-toc-sec-title' }, part.uiTitle), h('span', { className: 'sg-toc-cnt', title: sourceCount + ' 条事件' }, sourceCount + ' 条'), h('span', { className: 'sg-toc-nav-arrow', 'aria-hidden': 'true' }, '→'), h('span', { className: 'sg-directory-chevron', 'aria-hidden': 'true' }, '\u203a'))),
        h(DirectoryFold, { open, id: regionId }, h('div', { className: 'sg-topic-section-body' },
          h('div', { className: 'sg-leaf-head' },
            h('span', { className: 'sg-leaf-k', title: chapterName || undefined }, sectionNumber + ' · ' + sourceCount + ' 条事件'),
            h('h3', null, part.uiTitle),
            !paragraphs.length ? h('p', { className: 'sg-leaf-sum' }, '这一节暂时没有概要。') : null),
          // Keep the .0 control for focus, overview state and pagination; CSS
          // hides the "总览" label so the right page reads as prose + dated rows.
          (part.paragraphs || []).length ? h('div', { className: 'sg-topic-overview' }, h('h4', { className: 'sg-topic-overview-heading' }, h('button', { type: 'button', className: 'sg-topic-overview-toggle', 'aria-expanded': overviewOpen, 'aria-controls': regionId + '-overview', onClick: () => setOverviewOpen((current) => !current) }, h('span', { className: 'sg-directory-number' }, sectionNumber + '.0'), h('span', null, '总览'), h('span', { className: 'sg-directory-chevron', 'aria-hidden': 'true' }, '›'))),
            h(DirectoryFold, { open: overviewOpen, id: regionId + '-overview' }, (part.paragraphs || []).map((paragraph, paragraphIndex) => h('div', { key: paragraphIndex, className: 'sg-topic-overview-text', 'data-overview-paragraph-index': String(paragraphIndex) }, renderTopicProse(paragraph.text || '暂无总览'))))) : null,
          h(TopicEventList, { namespace, revision, topicId, sectionKey: part.uiKey, total: sourceCount, active: active && open, openEvent, numberPrefix: sectionNumber, onDirectoryChanged }),
          h('div', { className: 'sg-leaf-folio', 'aria-hidden': 'true' }, '— 第' + chapterOrdinal(chapter) + '章 · ' + sectionNumber + ' —'))))
    }

    function TopicChapter({ topic, number, namespace, revision, active, openEvent, onDirectoryChanged, expandRequest = 0, openSection = '', onSectionToggle }) {
      const [open, setOpen] = React.useState(true)
      const [otherOpen, setOtherOpen] = React.useState(false)
      React.useEffect(() => { if (expandRequest > 0) setOpen(true) }, [expandRequest])
      const regionId = 'sg-topic-chapter-' + encodeURIComponent(topic.id)
      const chapterLabel = '第' + chapterOrdinal(number) + '章'
      const displayTitle = chapterTitle(topic)
      const chapterEvents = topicSections(topic).reduce((sum, part) => sum + Number(part.sourceEventCount || 0), 0)
      return h('article', { className: 'sg-topic-chapter', 'data-topic-id': topic.id },
        h('header', { className: 'sg-topic-chapter-header' },
          h('span', { className: 'sg-topic-chapter-number', 'aria-hidden': 'true' }, String(number).padStart(2, '0')),
          h('div', { className: 'sg-topic-chapter-copy' }, h('h2', null, h('button', { type: 'button', className: 'sg-topic-chapter-toggle', title: displayTitle, 'data-count': String(chapterEvents), 'aria-expanded': open, 'aria-controls': regionId, 'aria-label': chapterLabel + ' ' + displayTitle, onClick: () => setOpen((current) => !current) }, h('span', { className: 'sg-topic-chapter-label' }, chapterLabel), h('span', { className: 'sg-topic-chapter-title' }, displayTitle), h('span', { className: 'sg-toc-cnt', title: chapterEvents + ' 条事件' }, chapterEvents + ' 条'), h('span', { className: 'sg-directory-chevron', 'aria-hidden': 'true' }, '›'))), topic.description ? h('p', { className: 'sg-topic-description' }, topic.description) : null)),
        h(DirectoryFold, { open, id: regionId }, h('div', { className: 'sg-topic-sections' },
          topicSections(topic).map((part, index) => { const selectionKey = topic.id + ':' + part.uiKey; return h(TopicSection, { key: part.uiKey, part, chapter: number, chapterName: chapterLabel + ' · ' + displayTitle, index: index + 1, topicId: topic.id, namespace, revision, open: openSection === selectionKey, onToggle: () => onSectionToggle?.(selectionKey, part), active: active && open, openEvent, onDirectoryChanged }) }),
          !(topic.sections || []).length ? h('p', { className: 'sg-topic-no-overview' }, '这个主题还没有小节。') : null,
          // Keep the unassigned-event disclosure for pagination and aria; CSS
          // hides its old "待归类事件" wording in the book view.
          (() => {
            const remaining = Number(topic.coverage?.unassignedEvents ?? topic.coverage?.omittedEvents ?? 0)
            return remaining ? h('details', { className: 'sg-topic-other-events', open: otherOpen, onToggle: (event) => setOtherOpen(event.currentTarget.open) }, h('summary', { 'data-count': String(remaining) }, '待归类事件 · ' + remaining), h(TopicEventList, { namespace, revision, topicId: topic.id, sectionKey: 'uncovered', total: remaining, active: active && open && otherOpen, openEvent, onDirectoryChanged })) : null
          })())))
    }

    function TopicRetryButton({ failure, namespace, revision, onDirectoryChanged }) {
      const scope = JSON.stringify([namespace, revision, failure.jobId])
      const [state, setState] = React.useState({ scope, busy: false, error: '' })
      const current = state.scope === scope ? state : { scope, busy: false, error: '' }
      const request = React.useRef(null)
      const scopeRef = React.useRef(scope)
      if (scopeRef.current !== scope) {
        request.current?.abort()
        request.current = null
        scopeRef.current = scope
      }
      React.useEffect(() => () => {
        if (scopeRef.current === scope) { request.current?.abort(); request.current = null }
      }, [scope])
      const retry = async () => {
        if (request.current) return
        const controller = new AbortController()
        request.current = controller
        setState({ scope, busy: true, error: '' })
        try {
          await api('topics/retry', { namespace, jobId: failure.jobId, expectedRevision: revision }, { method: 'POST', signal: controller.signal })
          if (request.current !== controller || controller.signal.aborted) return
          await onDirectoryChanged?.()
        } catch (reason) {
          if (request.current !== controller || controller.signal.aborted) return
          if (reason?.status === 409) await onDirectoryChanged?.()
          else setState({ scope, busy: false, error: '提交失败，请重试。' })
        } finally {
          if (request.current === controller) { request.current = null; setState((previous) => previous.scope === scope ? { ...previous, busy: false } : previous) }
        }
      }
      return h('div', { className: 'sg-topic-retry' },
        h('button', { type: 'button', className: 'sg-topic-status-details', disabled: current.busy || !revision, onClick: retry }, current.busy ? '正在提交…' : '重新归类这 ' + Number(failure.eventCount || 0) + ' 条'),
        current.error ? h('p', { role: 'alert' }, current.error) : null)
    }

    function TopicBootstrapNotice({ directory }) {
      if (!directory) return null
      const bootstrap = directory.bootstrap
      const working = bootstrap?.status === 'pending' || bootstrap?.status === 'running'
      const total = bootstrap?.total
      const completed = bootstrap?.completed
      // Counts are distinct source Events whose current topic and section work
      // is complete. Failed Events do not contribute to completed.
      const counted = Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(completed)
        && completed >= 0 && completed <= total
      // Only a run in flight deserves a standing notice. Unclassified memory
      // now lives at the end of the directory as an actionable section.
      if (!working || bootstrap?.total === 0) return null
      return h('aside', { className: 'sg-topic-bootstrap', 'aria-label': '主题目录构建状态' },
        h('p', { className: 'sg-muted' }, '正在构建历史主题目录' + (counted ? ' · 已处理 ' + completed + ' / ' + total + ' 条事件' : '')))
    }

    const DREAMING_STYLES = `.sg-dreaming{margin:0 0 20px;padding:14px 16px;border:1px solid var(--sg-border);border-radius:12px;background:var(--sg-surface)}.sg-dreaming-row{display:flex;align-items:center;gap:14px;flex-wrap:wrap}.sg-dreaming-animation{position:relative;width:48px;height:48px;flex:0 0 48px;color:var(--sg-accent)}.sg-dreaming-moon{display:block;font-size:43px;line-height:48px;animation:sg-dream-breathe 4s ease-in-out infinite}.sg-dreaming-star{position:absolute;right:0;top:1px;font-size:12px;animation:sg-dream-twinkle 3s ease-in-out infinite}.sg-dreaming-sleep{position:absolute;right:4px;bottom:1px;font-size:13px;animation:sg-dream-float 3s ease-in-out infinite}.sg-dreaming.resting .sg-dreaming-animation span{animation-play-state:paused}.sg-dreaming-copy{display:grid;gap:5px;flex:1;min-width:150px}.sg-dreaming-copy strong{font-size:14px;color:var(--sg-text)}.sg-dreaming-copy>span,.sg-dreaming p{font-size:12px;color:var(--sg-muted);line-height:1.6}.sg-dreaming-actions{display:flex;gap:8px;flex-wrap:wrap}.sg-dreaming button{padding:7px 12px;border:1px solid var(--sg-border);border-radius:7px;background:var(--sg-page);color:var(--sg-text);cursor:pointer}.sg-dreaming button:hover{border-color:var(--sg-accent)}.sg-dreaming button:disabled{opacity:.5;cursor:default}.sg-dreaming .sg-dreaming-stop{color:var(--sg-danger)}.sg-dreaming-state-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;width:fit-content}.sg-dreaming-state-pill.running{background:color-mix(in srgb,var(--sg-accent) 13%,transparent);color:var(--sg-accent)}.sg-dreaming-state-pill.paused{background:color-mix(in srgb,var(--sg-sand) 16%,transparent);color:var(--sg-sand)}.sg-dreaming-state-pill.done{background:color-mix(in srgb,var(--sg-good) 14%,transparent);color:var(--sg-good)}.sg-dreaming-state-dot{width:6px;height:6px;border-radius:50%;background:currentColor}.sg-dreaming-nums{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;font:600 12px var(--sg-mono)}.sg-dreaming-num{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:7px;border:1px solid var(--sg-hair);background:var(--sg-page);color:var(--sg-text)}.sg-dreaming-num.edit .sg-dreaming-ico{color:var(--sg-water)}.sg-dreaming-num.del .sg-dreaming-ico{color:var(--sg-danger)}.sg-dreaming-num.exp .sg-dreaming-ico{color:var(--sg-sand)}.sg-dreaming-num small{font-family:var(--sg-sans);font-size:11.5px;font-weight:500;color:var(--sg-muted)}.sg-dlg .sg-dreaming-nums{margin:4px 0 10px}.sg-letter-overlay{position:fixed;inset:0;z-index:2147483040;display:grid;place-items:center;padding:24px 18px;overflow-y:auto;background:color-mix(in srgb,var(--sg-page) 58%,transparent);backdrop-filter:blur(11px);-webkit-backdrop-filter:blur(11px);animation:sg-r6-pop .2s both}.sg-letter-envelope{--letter-line:32px;--sg-hand:"KaiTi","STKaiti","DFKai-SB","BiauKai","Lucida Handwriting",cursive,serif;--sg-sign:"STXingkai","FZShuTi","KaiTi","Lucida Handwriting",cursive,serif;--sg-letter-paper:color-mix(in srgb,var(--sg-sand) 6%,var(--sg-page));--sg-letter-ink:color-mix(in srgb,var(--sg-text) 92%,var(--sg-sand));position:relative;width:min(580px,100%);padding:26px 28px 22px;border:1px solid color-mix(in srgb,var(--sg-sand) 28%,var(--sg-border));border-radius:14px;background:var(--sg-letter-paper);color:var(--sg-letter-ink);box-shadow:0 24px 60px rgba(0,0,0,.18),0 4px 14px rgba(0,0,0,.06)}.sg-wax-seal{position:absolute;top:18px;right:22px;width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:color-mix(in srgb,var(--sg-sand) 14%,var(--sg-page));border:1.5px dashed color-mix(in srgb,var(--sg-sand) 55%,transparent);color:var(--sg-sand);transform:rotate(-8deg)}.sg-letter-header{padding-right:58px;margin-bottom:10px}.sg-letter-heading{margin:0;font:400 22px/1.3 var(--sg-sign);color:var(--sg-letter-ink);letter-spacing:.03em}.sg-letter-meta{display:inline-flex;align-items:center;gap:6px;margin-top:6px;margin-right:6px;padding:2px 8px;border-radius:6px;background:color-mix(in srgb,var(--sg-sand) 15%,transparent);color:var(--sg-sand);font:600 11px var(--sg-sans)}.sg-letter-meta.profile{background:color-mix(in srgb,var(--sg-accent) 13%,transparent);color:var(--sg-accent)}.sg-letter-body{background-image:linear-gradient(to bottom,transparent 0,transparent calc(var(--letter-line) - 6px),color-mix(in srgb,var(--sg-sand) 18%,transparent) calc(var(--letter-line) - 6px),color-mix(in srgb,var(--sg-sand) 18%,transparent) calc(var(--letter-line) - 5px),transparent calc(var(--letter-line) - 5px),transparent var(--letter-line));background-size:100% var(--letter-line);background-repeat:repeat-y}.sg-hand-prose{margin:0;font-family:var(--sg-hand);font-size:16.5px;line-height:var(--letter-line);color:var(--sg-letter-ink);letter-spacing:.015em}.sg-hand-prose p{margin:0}.sg-hand-prose p+p{text-indent:2em}.sg-letter-sign-row{display:flex;align-items:baseline;justify-content:flex-end;height:var(--letter-line);line-height:var(--letter-line);margin-top:var(--letter-line);font-family:var(--sg-sign);font-size:20px;color:var(--sg-letter-ink)}.sg-letter-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:16px;padding-top:12px;border-top:1px dashed var(--sg-border)}.sg-letter-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.sg-ps-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border:1px solid var(--sg-border);border-radius:6px;background:var(--sg-page);color:var(--sg-text);font-size:11.5px;cursor:pointer}.sg-ps-chip:hover:not(:disabled){border-color:var(--sg-accent)}.sg-ps-chip:disabled{opacity:.7;cursor:default}.sg-ps-chip.del{color:var(--sg-muted);text-decoration:line-through;cursor:default}.sg-ps-tag{font-weight:700}.sg-ps-tag.edit{color:var(--sg-water)}.sg-ps-tag.del{color:var(--sg-danger)}.sg-ps-tag.exp{color:var(--sg-sand)}.sg-ps-tag.daily{color:var(--sg-good)}.sg-letter-acts{display:inline-flex;align-items:center;gap:6px;margin-left:auto}.sg-letter-acts .sg-btn{height:30px;padding:0 13px;border:1px solid var(--sg-border);border-radius:7px;background:var(--sg-page);color:var(--sg-text);font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap}.sg-letter-acts .sg-btn.primary{border-color:var(--sg-text);background:var(--sg-text);color:var(--sg-page)}.sg-letter-acts .sg-btn.ghost{border-color:transparent;background:transparent;color:var(--sg-muted)}@media(max-width:600px){.sg-letter-envelope{--letter-line:28px;padding:20px 18px 18px}.sg-hand-prose{font-size:15px}.sg-letter-sign-row{font-size:18px}}@keyframes sg-dream-breathe{50%{opacity:.6;transform:translateY(-2px)}}@keyframes sg-dream-twinkle{50%{opacity:.25;transform:scale(.7)}}@keyframes sg-dream-float{50%{opacity:.4;transform:translate(2px,-5px)}}@media(prefers-reduced-motion:reduce){.sg-dreaming-animation span{animation:none!important}}`

    const DIRECTORY_PREVIEW_STYLES = `.sg-topic-directory-intro{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:14px}.sg-context-trigger{display:inline-flex;align-items:center;gap:7px;padding:5px 0;border:0;background:transparent;color:var(--sg-muted);font-size:12px;cursor:pointer}.sg-context-trigger:hover,.sg-context-trigger[aria-expanded=true]{color:var(--sg-accent)}.sg-dreaming-start{padding:6px 12px;border:0;border-radius:7px;background:var(--sg-soft);color:var(--sg-accent);font-size:12px;cursor:pointer}.sg-dreaming-start:disabled{opacity:.5;cursor:default}.sg-dreaming{flex:1 0 100%;margin:0;border:0;background:var(--sg-soft);padding:12px 14px}.sg-dreaming-animation{width:36px;height:40px;flex-basis:36px}.sg-dreaming-moon{font-size:34px;line-height:40px}.sg-dreaming-copy strong{font-size:13px}.sg-dreaming-copy>span{font-size:12px;color:var(--sg-muted)}.sg-dreaming-session{margin:5px 0 0 50px;padding:2px 0!important;border:0!important;background:transparent!important;color:var(--sg-accent)!important;font-size:12px!important}.sg-context-overlay{position:fixed;inset:0;z-index:2147483020;background:transparent}.sg-context-window{position:fixed;display:flex;flex-direction:column;width:min(520px,calc(100vw - 24px));padding:16px;border:1px solid var(--sg-border);border-radius:11px;background:var(--sg-page);color:var(--sg-text);box-shadow:0 12px 42px rgba(0,0,0,.25);overflow:auto}.sg-context-window-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.sg-context-window-head h3{font-size:14px;margin:0;font-weight:600}.sg-context-close{display:grid;place-items:center;width:29px;height:29px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--sg-muted);cursor:pointer}.sg-context-subtitle{font-size:12px;color:var(--sg-muted);margin:3px 0 13px}.sg-context-injection{margin:0;padding:13px;background:var(--sg-soft);border-radius:7px;font:12px/1.8 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--sg-text)}@media(max-width:600px){.sg-context-overlay{background:rgba(0,0,0,.32)}.sg-context-window{left:12px!important;right:12px!important;top:auto!important;bottom:12px;width:auto;border-radius:13px;max-height:80vh!important}.sg-dreaming-actions{margin-left:50px}.sg-dreaming-copy{min-width:140px}}`

    function DirectoryContextPreview({ context, active }) {
      const [open, setOpen] = React.useState(false)
      const [position, setPosition] = React.useState({ left: 12, top: 12, maxHeight: '70vh' })
      const trigger = React.useRef(null)
      const closeButton = React.useRef(null)
      const close = () => { setOpen(false); trigger.current?.focus?.() }
      React.useEffect(() => {
        if (!active || !context) setOpen(false)
      }, [active, context])
      React.useEffect(() => {
        if (!open || typeof window === 'undefined') return
        const place = () => {
          const rect = trigger.current?.getBoundingClientRect?.()
          const width = window.innerWidth || 800, height = window.innerHeight || 700
          const top = Math.max(12, Math.min((rect?.bottom || 80) + 8, height - 220))
          setPosition({ left: Math.max(12, Math.min(rect?.left || 12, width - Math.min(520, width - 24) - 12)), top, maxHeight: Math.max(180, height - top - 20) })
        }
        place(); closeButton.current?.focus?.()
        window.addEventListener('resize', place)
        const key = event => { if (event.key === 'Escape') close(); if (event.key === 'Tab') { event.preventDefault(); closeButton.current?.focus?.() } }
        window.addEventListener('keydown', key)
        return () => { window.removeEventListener('resize', place); window.removeEventListener('keydown', key) }
      }, [open])
      return h(React.Fragment, null,
        h('button', { type: 'button', ref: trigger, className: 'sg-context-trigger', 'aria-haspopup': 'dialog', 'aria-expanded': open, disabled: !context, onClick: () => setOpen(value => !value) }, 'AI 会看到的目录', h('span', { 'aria-hidden': 'true' }, '↗')),
        open ? h('div', { className: 'sg-context-overlay', onClick: close },
          h('section', { className: 'sg-context-window', style: position, role: 'dialog', 'aria-modal': true, 'aria-label': 'AI 会看到的目录', onClick: event => event.stopPropagation() },
            h('div', { className: 'sg-context-window-head' }, h('h3', null, 'AI 会看到的目录'), h('button', { type: 'button', ref: closeButton, className: 'sg-context-close', 'aria-label': '关闭目录预览', onClick: close }, '×')),
            h('p', { className: 'sg-context-subtitle' }, '以下目录内容默认提供给 AI'), h('pre', { className: 'sg-context-injection' }, context))) : null)
    }

    const DREAMING_MARKS = {
      moon: 'M13.8 10.6A6 6 0 0 1 5.4 2.2a6.1 6.1 0 1 0 8.4 8.4Z',
      mail: 'M2 3.5h12v9H2z M2.5 4 8 8.5l5.5-4.5',
      undo: 'M5.5 3.5 2 7l3.5 3.5M2.5 7H9a3.5 3.5 0 1 1 0 7H6',
      pause: 'M6 3.5v9m4-9v9',
      resume: 'M5 3.5l7 4.5-7 4.5z',
      stop: 'M4.5 4.5h7v7h-7z',
      close: 'm4 4 8 8m0-8-8 8',
      more: 'm6 4 4 4-4 4',
    }

    const DREAMING_PHASES = [
      { key: 'orient', label: '1 定向', short: '定向' },
      { key: 'gather', label: '2 核实', short: '核实' },
      { key: 'consolidate', label: '3 整合', short: '整合' },
      { key: 'prune', label: '4 收口', short: '收口' },
    ]

    const DREAMING_ACTION_LABELS = {
      create: '新增',
      update: '修改',
      merge: '合并',
      supersede: '替代',
      delete: '删除',
    }

    function DreamingMark({ name }) {
      return h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: DREAMING_MARKS[name] }))
    }

    function DreamingPhaseBar({ phase }) {
      const activeIndex = DREAMING_PHASES.findIndex(step => step.key === phase)
      if (activeIndex < 0) return null
      return h('div', { className: 'sg-dreaming-phases', role: 'list', 'aria-label': 'Dreaming 阶段', 'data-testid': 'stratagate-dreaming-phases' },
        DREAMING_PHASES.map((step, index) => {
          const state = index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'pending'
          return h('div', { key: step.key, role: 'listitem', className: 'sg-dreaming-phase ' + state, 'aria-current': state === 'active' ? 'step' : undefined },
            h('span', { className: 'sg-dreaming-phase-dot', 'aria-hidden': 'true' }),
            h('span', { className: 'sg-dreaming-phase-label' }, step.label))
        }))
    }

    function DreamingChangesModal({ namespace, runs, onReverted, onClose }) {
      const [busyKey, setBusyKey] = React.useState('')
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !busyKey) { event.preventDefault(); onClose() }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [busyKey, onClose])
      const revert = async (runId, changeId) => {
        const key = changeId ? runId + ':' + changeId : runId
        if (busyKey) return
        setBusyKey(key); setError('')
        try {
          const response = await api('dreaming', { namespace, action: 'revert' }, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(changeId ? { runId, changeId } : { runId }),
          })
          await onReverted?.(response?.dreaming)
        } catch (reason) {
          setError(reason?.message || '恢复失败，请稍后重试。')
        } finally { setBusyKey('') }
      }
      const formatTime = (iso) => typeof iso === 'string' && iso.length >= 16 ? iso.slice(0, 16).replace('T', ' ') : ''
      return h('div', { className: 'sg-import-overlay', role: 'presentation', onClick: event => { if (event.target === event.currentTarget && !busyKey) onClose() } },
        h('section', { className: 'sg-dreaming-changes-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sg-dreaming-changes-title', 'data-testid': 'stratagate-dreaming-changes-modal' },
          h('div', { className: 'sg-dreaming-changes-head' },
            h('h3', { id: 'sg-dreaming-changes-title' }, 'Dreaming 事件改动与恢复'),
            h('button', { type: 'button', className: 'sg-btn ghost', disabled: Boolean(busyKey), onClick: onClose }, '关闭')),
          error ? h('p', { className: 'sg-dreaming-failure', role: 'alert' }, error) : null,
          h('div', { className: 'sg-dreaming-changes-body' },
            runs.length ? runs.map(group => {
              const runBusy = busyKey === group.runId
              return h('section', { key: group.runId, className: 'sg-dreaming-run-card', 'data-testid': 'dreaming-snapshot-run' },
                h('div', { className: 'sg-dreaming-run-head' },
                  h('span', { className: 'sg-dreaming-run-time' }, (formatTime(group.createdAt) || '近期 Dreaming') + ' · 共 ' + group.totalCount + ' 项事件改动'),
                  group.revertibleCount > 0
                    ? h('button', { type: 'button', className: 'sg-dreaming-revert-btn', 'data-testid': 'dreaming-revert-run', disabled: Boolean(busyKey), onClick: () => revert(group.runId) },
                      runBusy ? '正在撤销…' : '撤销整轮事件改动')
                    : h('span', { className: 'sg-dreaming-reverted-tag' }, '本轮已全部恢复')),
                h('ul', { className: 'sg-dreaming-run-list' },
                  group.items.map(item => {
                    const itemKey = group.runId + ':' + item.changeId
                    const actionName = DREAMING_ACTION_LABELS[item.action] || '改动'
                    return h('li', { key: item.changeId, className: 'sg-dreaming-change-row' },
                      h('span', { className: 'sg-dreaming-action-tag ' + (item.action || 'update') }, actionName),
                      h('div', { className: 'sg-dreaming-change-copy' },
                        h('strong', null, item.label),
                        item.detail ? h('span', null, item.detail) : null),
                      item.canRevert
                        ? h('button', { type: 'button', className: 'sg-dreaming-revert-btn', 'data-testid': 'dreaming-revert-item', disabled: Boolean(busyKey), onClick: () => revert(group.runId, item.changeId) },
                          busyKey === itemKey ? '恢复中…' : '恢复')
                        : h('span', { className: 'sg-dreaming-reverted-tag' }, '已恢复'))
                  })))
            }) : h('p', { className: 'sg-muted' }, '当前没有可恢复的事件快照。'))))
    }

    function DreamingLetterModal({ namespace, dates, date, onDate, onClose, onDirectoryChanged }) {
      const dialogRef = React.useRef(null)
      const [letter, setLetter] = React.useState(null)
      const [error, setError] = React.useState('')
      const [retry, setRetry] = React.useState(0)
      const [revertBusy, setRevertBusy] = React.useState('')
      const [revertError, setRevertError] = React.useState('')
      React.useEffect(() => {
        const dialog = dialogRef.current
        dialog?.showModal()
        return () => dialog?.close()
      }, [])
      React.useEffect(() => {
        const controller = new AbortController()
        setError(''); setRevertError('')
        api('letters/note', { namespace, date }, { signal: controller.signal }).then(value => {
          if (!controller.signal.aborted) setLetter(value)
        }).catch(() => {
          if (!controller.signal.aborted) setError('来信读取失败。')
        })
        if (dialogRef.current) dialogRef.current.scrollTop = 0
        return () => controller.abort()
      }, [namespace, date, retry])
      const revertItem = async (runId, changeId) => {
        const key = changeId ? runId + ':' + changeId : runId
        if (!runId || revertBusy) return
        setRevertBusy(key); setRevertError('')
        try {
          await api('dreaming', { namespace, action: 'revert' }, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(changeId ? { runId, changeId } : { runId }),
          })
          setRetry(value => value + 1)
          await onDirectoryChanged?.()
        } catch (reason) {
          setRevertError(reason?.message || '恢复失败，请稍后重试。')
        } finally { setRevertBusy('') }
      }
      const current = letter?.date === date ? letter : null
      const runs = (current?.reports || []).map(dreamingChangesOf)
      const items = runs.flatMap(run => run.items)
      const edited = runs.reduce((sum, run) => sum + run.editedEvents, 0)
      const deleted = runs.reduce((sum, run) => sum + run.deletedEvents, 0)
      const experiences = runs.reduce((sum, run) => sum + run.experiences, 0)
      const directoryUpdates = items.filter(item => item.kind === 'directory-md').length
      const dailyUpdates = items.filter(item => item.kind === 'daily-note').length
      const groups = [
        ['event-edit', '修改的事件', edited],
        ['event-delete', '删除的事件', deleted],
        ['experience', '提炼出的经验', experiences],
        ['directory-md', '更新长期记忆地图', directoryUpdates],
        ['daily-note', '更新每日笔记', dailyUpdates],
      ]
      const countParts = [
        edited ? `修改 ${edited} 个事件` : '',
        deleted ? `删除 ${deleted} 个事件` : '',
        experiences ? `提炼 ${experiences} 条经验` : '',
        directoryUpdates ? '更新记忆地图' : '',
        dailyUpdates ? `更新 ${dailyUpdates} 篇笔记` : '',
      ].filter(Boolean)
      const counts = countParts.join(' · ')
      const revertibleRunIds = [...new Set(items.filter(item => item.canRevert && item.runId).map(item => item.runId))]
      const badgeLabel = current?.source === 'legacy' ? '历史来信' : current ? '整理简报' : ''
      const badgeTitle = current?.source === 'legacy'
        ? '历史归档来信（只读保留）'
        : '由 Dreaming 整理结果零成本生成，不额外调用模型'
      return h('dialog', { ref: dialogRef, className: 'sg-daily-letter', 'aria-labelledby': 'sg-letter-heading',
        onCancel: event => { event.preventDefault(); onClose() },
        onClick: event => { if (event.target === event.currentTarget) onClose() } },
        h('article', null,
          h('header', null,
            h('div', { className: 'sg-daily-letter-meta-wrap' },
              h('time', { dateTime: date }, date.replaceAll('-', '.')),
              badgeLabel ? h('span', { className: 'sg-daily-letter-badge' + (current?.source === 'legacy' ? ' legacy' : ''), title: badgeTitle, 'data-testid': 'dreaming-letter-source' }, badgeLabel) : null),
            h('button', { type: 'button', className: 'sg-daily-letter-close', 'aria-label': '收起信件', onClick: onClose }, h(DreamingMark, { name: 'close' }))),
          h('h2', { id: 'sg-letter-heading' }, current?.title || '记忆整理简报'),
          current ? h('div', { className: 'sg-daily-letter-lines' },
            ...current.paragraphs.map((text, index) => h('p', { key: index }, text)),
            h('p', { className: 'sg-daily-letter-signature' }, '—— ' + current.signature)) : error
              ? h('p', { role: 'alert' }, error, ' ', h('button', { type: 'button', onClick: () => setRetry(value => value + 1) }, '重试'))
              : h('p', { role: 'status' }, '正在读取来信…'),
          countParts.length ? h('details', { key: date, className: 'sg-daily-letter-changes' },
            h('summary', null, counts, h(DreamingMark, { name: 'more' })),
            revertError ? h('p', { className: 'sg-daily-letter-revert-err', role: 'alert' }, revertError) : null,
            groups.filter(([, , count]) => count > 0).map(([kind, label, count]) => {
              const group = items.filter(item => item.kind === kind)
              const showRunRevert = (kind === 'event-edit' || kind === 'event-delete') && revertibleRunIds.length === 1 && group.some(item => item.canRevert)
              return h('section', { key: kind },
                h('div', { className: 'sg-daily-letter-changes-head' },
                  h('h3', null, label),
                  showRunRevert ? h('button', { type: 'button', className: 'sg-letter-revert-btn', disabled: Boolean(revertBusy), onClick: () => revertItem(revertibleRunIds[0]) },
                    revertBusy === revertibleRunIds[0] ? '撤销中…' : '撤销本轮事件改动') : null),
                h('ul', null, group.map((item, index) => {
                  const hasAction = Boolean(item.changeId && item.runId && (item.canRevert || item.revertedAt))
                  const key = hasAction ? item.runId + ':' + item.changeId : ''
                  return h('li', { key: item.changeId || index, className: hasAction ? 'has-action' : undefined },
                    h('strong', null, item.label),
                    item.detail ? h('span', null, item.detail) : hasAction ? h('span', null, '') : null,
                    hasAction ? (item.canRevert
                      ? h('button', { type: 'button', className: 'sg-letter-revert-btn', disabled: Boolean(revertBusy), onClick: () => revertItem(item.runId, item.changeId) },
                        revertBusy === key ? '恢复中…' : '恢复')
                      : h('span', { className: 'sg-letter-reverted' }, '已恢复')) : null)
                })),
                group.length < count ? h('p', null, '部分改动没有留存明细。') : null)
            })) : null,
          dates.length > 1 ? h('footer', null,
            h('details', { className: 'sg-daily-letter-history' },
              h('summary', null, '往期来信', h(DreamingMark, { name: 'more' })),
              h('div', { className: 'sg-daily-letter-dates' }, dates.map(entry =>
                h('button', { key: entry, type: 'button', 'aria-pressed': date === entry, onClick: () => onDate(entry) },
                  h('time', { dateTime: entry }, entry.replaceAll('-', '.'))))))) : null))
    }

    function formatDreamingIncidentTime(iso) {
      if (typeof iso !== 'string' || !iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return iso.slice(5, 16).replace('T', ' ')
      const pad = (v) => String(v).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function describeDreamingFailure(reason, category) {
      const text = String(reason || '')
      const kind = String(category || '')
      if (kind === 'authentication' || /401|403|unauthori|forbidden|api.?key|余额|balance|insufficient/i.test(text)) {
        return {
          short: '鉴权异常，整理已停',
          title: '模型鉴权或余额异常',
          guidance: '请先检查 DeepSeek / 模型 API Key 与余额配置，修复后点右侧「立即重试」。',
        }
      }
      if (kind === 'rate-limit' || kind === 'timeout' || kind === 'network' || /429|rate.?limit|timeout|timed out|超时|network|fetch|econn/i.test(text)) {
        return {
          short: '整理连续未完成',
          title: '上次整理因接口繁忙未完成',
          guidance: '已完成改动已保留；通常下次自动整理会自行恢复，也可以现在点「立即重试」。',
        }
      }
      if (kind === 'storage' || /sqlite|database|storage|enospc|eacces/i.test(text)) {
        return {
          short: '本地存储写入受阻',
          title: '本地存储写入受阻',
          guidance: '请确认磁盘空间与数据库权限正常后，点右侧「立即重试」。',
        }
      }
      return {
        short: '整理连续未完成',
        title: '上次整理未完成',
        guidance: '已完成改动已保留；可先点「立即重试」，如持续出现请复制排查信息反馈。',
      }
    }

    function DreamingPanel({ namespace, initialRun, active, available, settings = false, onDirectoryChanged, onOpenDreamingSession, onOpenDreamingPage }) {
      const [run, setRun] = React.useState(initialRun || null)
      const [statusReady, setStatusReady] = React.useState(Boolean(initialRun))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [confirmStop, setConfirmStop] = React.useState(false)
      const stopDialog = React.useRef(null)
      const stopTrigger = React.useRef(null)
      React.useEffect(() => {
        if (!confirmStop) return undefined
        const previous = stopTrigger.current
        stopDialog.current?.querySelector('button')?.focus?.()
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !busy) { event.preventDefault(); setConfirmStop(false) }
          if (event.key !== 'Tab') return
          const buttons = [...(stopDialog.current?.querySelectorAll('button:not(:disabled)') || [])]
          if (!buttons.length) return
          const first = buttons[0]; const last = buttons.at(-1)
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown); if (previous?.isConnected) previous.focus?.() }
      }, [confirmStop, busy])
      const request = React.useRef(null)
      const previousStatus = React.useRef(initialRun?.status)
      const previousRunId = React.useRef(initialRun?.id)
      const [toast, setToast] = React.useState('')
      const [letterDates, setLetterDates] = React.useState([])
      const [letterDate, setLetterDate] = React.useState('')
      const [recentRuns, setRecentRuns] = React.useState([])
      const [recentIncidents, setRecentIncidents] = React.useState([])
      const [budgetAdvisory, setBudgetAdvisory] = React.useState(null)
      const [needsAttention, setNeedsAttention] = React.useState(false)
      const [lastFailureCategory, setLastFailureCategory] = React.useState('')
      const [dismissedErrorKey, setDismissedErrorKey] = React.useState('')
      const [dismissedBudgetKey, setDismissedBudgetKey] = React.useState('')
      const [copiedDiag, setCopiedDiag] = React.useState(false)
      const [changesOpen, setChangesOpen] = React.useState(false)
      const [prefs, setPrefs] = React.useState({ autoEnabled: true, workspaceAutoEnabled: true, dailyTokenBudget: 5_000_000 })
      const [workspaceAvailable, setWorkspaceAvailable] = React.useState(true)
      const [workspaceUnavailableReason, setWorkspaceUnavailableReason] = React.useState('')
      const [usage, setUsage] = React.useState({ reportedTokens: 0, rawReportedTokens: 0, cacheReadTokens: 0, cacheReadWeight: 0.1, estimatedTokens: 0, effectiveTokens: 0, calls: 0, budget: 5_000_000, budgetExceeded: false })
      const [budgetDraft, setBudgetDraft] = React.useState('500')
      const [budgetDirty, setBudgetDirty] = React.useState(false)
      const [prefBusy, setPrefBusy] = React.useState('')
      const [prefStatus, setPrefStatus] = React.useState({ kind: '', text: '' })
      React.useEffect(() => {
        if (initialRun && (!run || initialRun.updatedAt > run.updatedAt)) {
          if (initialRun.status === 'completed' && previousStatus.current && previousStatus.current !== 'completed') {
            setToast('本轮 Dreaming 已完成')
            previousStatus.current = 'completed'
          }
          setRun(initialRun)
          previousRunId.current = initialRun.id
        }
      }, [initialRun])
      React.useEffect(() => {
        if (!toast) return undefined
        const timer = window.setTimeout(() => setToast(''), 3600)
        return () => window.clearTimeout(timer)
      }, [toast])
      const accept = React.useCallback((value, announce = true) => {
        const next = value?.run || null
        const changed = previousRunId.current !== next?.id || previousStatus.current !== next?.status
        if (next && changed && (settings || ['completed', 'paused', 'terminated'].includes(next.status))) void onDirectoryChanged?.()
        if (announce && next?.status === 'completed' && changed) setToast('本轮 Dreaming 已完成')
        previousRunId.current = next?.id
        previousStatus.current = next?.status
        setLetterDates(Array.isArray(value?.letterDates) ? value.letterDates : [])
        if (Array.isArray(value?.recentRuns)) setRecentRuns(value.recentRuns)
        if (Array.isArray(value?.recentIncidents)) setRecentIncidents(value.recentIncidents)
        if (value?.budgetAdvisory !== undefined) setBudgetAdvisory(value.budgetAdvisory || null)
        else if (value?.schedule?.budgetAdvisory !== undefined) setBudgetAdvisory(value.schedule.budgetAdvisory || null)
        if (value?.schedule?.needsAttention !== undefined) setNeedsAttention(Boolean(value.schedule.needsAttention))
        if (value?.schedule?.lastFailureCategory !== undefined) setLastFailureCategory(value.schedule.lastFailureCategory || '')
        if (value?.settings && typeof value.settings === 'object') {
          const nextPrefs = {
            autoEnabled: value.settings.autoEnabled !== false,
            workspaceAutoEnabled: value.settings.workspaceAutoEnabled !== false,
            dailyTokenBudget: Number.isFinite(Number(value.settings.dailyTokenBudget)) ? Number(value.settings.dailyTokenBudget) : 5_000_000,
          }
          setPrefs(nextPrefs)
          if (!budgetDirty) setBudgetDraft(String(Math.round(nextPrefs.dailyTokenBudget / 10_000)))
        }
        if (value?.workspaceAvailable !== undefined) {
          setWorkspaceAvailable(value.workspaceAvailable !== false)
          setWorkspaceUnavailableReason(typeof value.workspaceUnavailableReason === 'string' ? value.workspaceUnavailableReason : '')
        }
        if (value?.usage && typeof value.usage === 'object') {
          setUsage({
            reportedTokens: Number(value.usage.reportedTokens || 0),
            rawReportedTokens: Number(value.usage.rawReportedTokens || 0),
            cacheReadTokens: Number(value.usage.cacheReadTokens || 0),
            cacheReadWeight: Number(value.usage.cacheReadWeight ?? 0.1),
            estimatedTokens: Number(value.usage.estimatedTokens || 0),
            effectiveTokens: Number(value.usage.effectiveTokens || 0),
            calls: Number(value.usage.calls || 0),
            budget: Number(value.usage.budget ?? 5_000_000),
            budgetExceeded: Boolean(value.usage.budgetExceeded),
          })
        }
        setRun(next); setStatusReady(true); setError('')
      }, [settings, onDirectoryChanged, budgetDirty])
      React.useEffect(() => {
        if (!active || !namespace || busy) return
        const pollingDelay = ['running', 'pausing'].includes(run?.status) ? 2000 : 45_000
        const controller = new AbortController()
        let timer
        const poll = () => api('dreaming', { namespace }, { signal: controller.signal }).then(value => {
          if (!controller.signal.aborted && !request.current) accept(value, statusReady)
        }).catch(() => {
          if (!controller.signal.aborted) setError('状态读取失败，可重新读取。')
        }).finally(() => { if (!controller.signal.aborted) timer = window.setTimeout(poll, pollingDelay) })
        timer = window.setTimeout(poll, statusReady ? pollingDelay : 0)
        return () => { controller.abort(); window.clearTimeout(timer) }
      }, [active, namespace, busy, statusReady, run?.id, run?.status, accept])
      React.useEffect(() => () => request.current?.abort(), [])
      const control = async action => {
        if (request.current) return
        const controller = new AbortController()
        request.current = controller; setBusy(action); setError('')
        try {
          const signal = controller.signal
          if (action === 'refresh') {
            accept(await api('dreaming', { namespace }, { signal }), statusReady)
          } else {
            const params = { namespace, action }
            if (action !== 'start') params.id = run.id
            accept(await api('dreaming', params, { method: 'POST', signal }))
          }
        } catch (reason) {
          if (!controller.signal.aborted) setError(action === 'refresh' ? '状态读取失败，请稍后重试。' : reason?.message || '操作失败，请重试。')
        }
        finally { if (request.current === controller) { request.current = null; setBusy(false) } }
      }
      const running = run?.status === 'running'
      const pausing = run?.status === 'pausing'
      const paused = run?.status === 'paused'
      const outstanding = running || pausing || paused
      const openSession = async () => {
        if (busy) return
        setBusy(true); setError('')
        try {
          const response = await api('dreaming', { namespace, action: 'open-session', id: run.id }, { method: 'POST' })
          if (response.available === false) { setError(response.reason); return }
          if (!response.sessionId || !onOpenDreamingSession) throw new Error('当前宿主无法打开 Dreaming 会话')
          if (response.archived) await onOpenDreamingSession(response.sessionId, true)
          else await onOpenDreamingSession(response.sessionId)
        } catch (reason) {
          const message = reason?.message || '无法打开会话，请稍后重试。'
          setError(/sessions\.retain:\s*unknown session\b/i.test(message) ? '该次 Dreaming 的宿主会话记录已不在当前宿主列表中，已保存的记忆改动仍保留；可查看「改动记录」或开启新一轮 Dreaming。' : message)
        }
        finally { setBusy(false) }
      }
      const changes = dreamingChangesOf(run)
      const safeRecentRuns = Array.isArray(recentRuns) ? recentRuns : []
      const revertibleCount = safeRecentRuns.reduce((sum, group) => sum + Number(group.revertibleCount || 0), 0)
      const hasSnapshots = safeRecentRuns.length > 0
      const phaseShort = DREAMING_PHASES.find(step => step.key === run?.phase)?.short || ''
      const handleReverted = async (dreamingPayload) => {
        if (dreamingPayload) accept(dreamingPayload, false)
        setToast('已恢复选中的事件改动')
        await onDirectoryChanged?.()
      }
      const changesModal = changesOpen ? h(DreamingChangesModal, {
        namespace,
        runs: safeRecentRuns,
        onReverted: handleReverted,
        onClose: () => setChangesOpen(false),
      }) : null
      const formatWan = (tokens) => {
        const num = Number(tokens || 0)
        if (num >= 10_000) {
          const wan = num / 10_000
          return (Number.isInteger(wan) ? String(wan) : wan.toFixed(1)) + ' 万'
        }
        return num.toLocaleString('zh-CN')
      }
      const savePrefs = async (key, patch, successText) => {
        if (prefBusy) return
        setPrefBusy(key); setPrefStatus({ kind: '', text: '' })
        try {
          const updated = await api('dreaming', { namespace, action: 'settings' }, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          setBudgetDirty(false)
          accept(updated, false)
          setPrefStatus({ kind: 'saved', text: successText })
        } catch (reason) {
          setPrefStatus({ kind: 'failed', text: '保存失败：' + String(reason?.message || reason) })
        } finally { setPrefBusy('') }
      }
      const saveBudget = () => {
        const wan = Number(budgetDraft)
        if (!Number.isFinite(wan) || wan < 0 || wan > 20_000) {
          setPrefStatus({ kind: 'failed', text: '请输入 0 到 20000 之间的数字（单位：万 Token，0 表示不限）。' })
          return
        }
        const tokens = Math.round(wan * 10_000)
        void savePrefs('budget', { dailyTokenBudget: tokens }, tokens === 0 ? '已关闭每日 Token 上限' : '每日上限已保存为 ' + Math.round(tokens / 10_000) + ' 万 Token')
      }
      const sessionArchived = Boolean(run?.sessionArchived) || run?.pauseReason === 'archived'
      const archivedReason = 'Dreaming 会话已归档，请先在侧栏取消归档再继续，或终止本轮。'
      const effectiveReason = paused && sessionArchived
        ? (run?.reason && /归档/.test(run.reason) ? run.reason : archivedReason)
        : run?.reason
      const changesLabel = revertibleCount > 0 ? '撤销改动 (' + revertibleCount + ')' : '改动记录'
      const renderPrefsSection = () => {
        const budget = Number(prefs.dailyTokenBudget || 0)
        const ratio = budget > 0 ? Math.min(100, Math.round((usage.effectiveTokens / budget) * 100)) : 0
        const barTone = usage.budgetExceeded ? 'over' : ratio >= 80 ? 'warn' : ''
        const savedBudgetWan = String(Math.round(budget / 10_000))
        const usageNotes = []
        if (usage.cacheReadTokens > 0) usageNotes.push('缓存命中 ' + formatWan(usage.cacheReadTokens) + '已按 ' + usage.cacheReadWeight + ' 倍折算')
        if (usage.estimatedTokens > 0) usageNotes.push('含估算用量约 ' + formatWan(usage.estimatedTokens))
        const workspaceAutoDesc = !workspaceAvailable
          ? (workspaceUnavailableReason || '当前工作区暂不支持自动 Dreaming。')
          : !prefs.autoEnabled
            ? '全局自动 Dreaming 已关闭，需先开启上方全局开关。'
            : workspaceUnavailableReason
              ? '本地项目目录暂不可用，自动 Dreaming 将仅基于记忆库内容运行（不读取本地代码）。'
              : '关闭后仅跳过当前工作区，不影响其他项目。'
        return h('div', { className: 'sg-dreaming-prefs', 'data-testid': 'stratagate-dreaming-settings' },
          h('div', { className: 'sg-dreaming-pref-row' },
            h('div', { className: 'sg-dreaming-pref-copy' },
              h('span', { className: 'sg-dreaming-pref-label' }, '自动 Dreaming（全局）'),
              h('span', { className: 'sg-dreaming-pref-desc' }, '关闭后所有工作区都不再自动运行 Dreaming；开启时攒满 5 条新事件（或有待复核经验/失败任务）按周期自动整理，仍可随时手动启动。')),
            h('button', {
              type: 'button',
              className: 'sg-setting-switch',
              role: 'switch',
              'aria-label': '自动 Dreaming（全局）',
              'aria-checked': prefs.autoEnabled,
              disabled: !statusReady || Boolean(prefBusy),
              onClick: () => void savePrefs('auto', { autoEnabled: !prefs.autoEnabled }, !prefs.autoEnabled ? '已开启全局自动 Dreaming' : '已关闭全局自动 Dreaming'),
            })),
          h('div', { className: 'sg-dreaming-pref-row' },
            h('div', { className: 'sg-dreaming-pref-copy' },
              h('span', { className: 'sg-dreaming-pref-label' }, '本工作区自动 Dreaming'),
              h('span', { className: 'sg-dreaming-pref-desc' }, workspaceAutoDesc)),
            h('button', {
              type: 'button',
              className: 'sg-setting-switch',
              role: 'switch',
              'aria-label': '本工作区自动 Dreaming',
              'aria-checked': prefs.workspaceAutoEnabled,
              disabled: !statusReady || Boolean(prefBusy),
              onClick: () => void savePrefs('workspaceAuto', { workspaceAutoEnabled: !prefs.workspaceAutoEnabled }, !prefs.workspaceAutoEnabled ? '已开启本工作区自动 Dreaming' : '已关闭本工作区自动 Dreaming'),
            })),
          h('div', { className: 'sg-dreaming-pref-row' },
            h('div', { className: 'sg-dreaming-pref-copy' },
              h('span', { className: 'sg-dreaming-pref-label' }, '每日 Token 上限'),
              h('span', { className: 'sg-dreaming-pref-desc' }, '默认 500 万/天（0 为不限），本地零点重置；缓存命中按 0.1 倍折算。')),
            h('div', { className: 'sg-dreaming-budget-ctrl' },
              h('input', {
                type: 'number',
                className: 'sg-dreaming-budget-input',
                'aria-label': '每日 Token 上限（万）',
                min: 0,
                max: 20000,
                step: 50,
                value: budgetDraft,
                disabled: !statusReady || Boolean(prefBusy),
                onChange: (event) => { setBudgetDraft(event.target.value); setBudgetDirty(true) },
                onKeyDown: (event) => { if (event.key === 'Enter') saveBudget() },
              }),
              h('span', { className: 'sg-dreaming-budget-unit' }, '万'),
              h('button', {
                type: 'button',
                className: 'sg-dreaming-budget-save',
                disabled: !statusReady || Boolean(prefBusy) || (!budgetDirty && budgetDraft === savedBudgetWan),
                onClick: saveBudget,
              }, prefBusy === 'budget' ? '保存中…' : '保存'))),
          h('div', { className: 'sg-dreaming-usage', 'data-testid': 'stratagate-dreaming-usage' },
            h('div', { className: 'sg-dreaming-usage-head' },
              h('span', { className: 'sg-dreaming-pref-label' }, '今日消耗'),
              h('span', { className: 'sg-dreaming-usage-nums' },
                '已用 ' + formatWan(usage.effectiveTokens) + ' / ' + (budget > 0 ? formatWan(budget) : '不限') + '（' + usage.calls + ' 次调用）')),
            budget > 0 ? h('div', { className: 'sg-dreaming-usage-bar', 'aria-hidden': 'true' },
              h('div', { className: 'sg-dreaming-usage-fill' + (barTone ? ' ' + barTone : ''), style: { width: ratio + '%' } })) : null,
            usage.budgetExceeded
              ? h('span', { className: 'sg-dreaming-pref-desc' }, '今日额度已用完，进度已保存；明日零点自动继续，也可调高上限。')
              : usageNotes.length
                ? h('span', { className: 'sg-dreaming-pref-desc' }, usageNotes.join('，') + '。')
                : null),
          budgetAdvisory?.shouldSuggestIncrease ? h('div', { className: 'sg-dreaming-advisory', 'data-testid': 'stratagate-dreaming-budget-advisory', role: 'status' },
            h('div', { className: 'sg-dreaming-advisory-copy' },
              h('strong', null, '近期多次用满 Dreaming 每日额度'),
              h('span', null, '最近 ' + (budgetAdvisory.windowDays || 7) + ' 天已有 ' + budgetAdvisory.recentExhaustedDays + ' 天用满每日额度' + (budgetAdvisory.warehouseRemaining > 0 ? '（仍有 ' + budgetAdvisory.warehouseRemaining + ' 条待整理）' : '') + '，建议适当调高上限。')),
            budgetAdvisory.suggestedBudget ? h('button', {
              type: 'button',
              className: 'sg-dreaming-advisory-btn',
              'data-testid': 'stratagate-dreaming-apply-suggested-budget',
              disabled: !statusReady || Boolean(prefBusy),
              onClick: () => {
                const target = Number(budgetAdvisory.suggestedBudget)
                setBudgetDraft(String(Math.round(target / 10_000)))
                void savePrefs('budget', { dailyTokenBudget: target }, '每日上限已调高至 ' + formatWan(target) + ' Token')
              },
            }, prefBusy === 'budget' ? '保存中…' : '调至 ' + formatWan(budgetAdvisory.suggestedBudget)) : null) : null,
          prefStatus.text ? h('p', { className: 'sg-dreaming-pref-status ' + prefStatus.kind, role: prefStatus.kind === 'failed' ? 'alert' : 'status', 'aria-live': 'polite' }, prefStatus.text) : null)
      }
      const safeIncidents = Array.isArray(recentIncidents) ? recentIncidents : []
      const copyDiagnostic = () => {
        const lines = [
          'StrataGate Dreaming 排查信息',
          'namespace: ' + String(namespace || '—'),
          'run: ' + String(run?.id || '—') + ' (' + String(run?.status || '—') + (run?.pauseReason ? '/' + run.pauseReason : '') + ')',
          'updatedAt: ' + String(run?.updatedAt || '—'),
          ...(lastFailureCategory ? ['category: ' + lastFailureCategory] : []),
          ...(run?.reason ? ['reason: ' + run.reason] : []),
          'dailyUsage: ' + usage.effectiveTokens + ' / ' + usage.budget + ' (' + usage.calls + ' calls)',
          ...(safeIncidents.length ? ['recentIncidents:', ...safeIncidents.slice(0, 6).map((item) => '  - [' + (item.at || '') + '] ' + (item.category || 'error') + ': ' + (item.summary || ''))] : []),
        ]
        try {
          void window.navigator?.clipboard?.writeText?.(lines.join('\n'))
          setCopiedDiag(true)
          window.setTimeout(() => setCopiedDiag(false), 2500)
        } catch {}
      }
      const renderIncidentsSection = () => {
        if (!safeIncidents.length) return null
        return h('details', { className: 'sg-dreaming-incidents', 'data-testid': 'stratagate-dreaming-incidents' },
          h('summary', null, '排查记录（近 7 天 · ' + safeIncidents.length + ' 条）'),
          h('div', { className: 'sg-dreaming-incidents-tools' },
            h('button', { type: 'button', className: 'sg-dreaming-notice-btn ghost', onClick: copyDiagnostic }, copiedDiag ? '✓ 已复制' : '复制排查信息')),
          h('ul', { className: 'sg-dreaming-incident-list' },
            safeIncidents.map((item) => {
              const isBudget = item.category === 'budget-paused' || /额度已用完|上限/.test(item.summary || '')
              return h('li', { key: item.id, className: 'sg-dreaming-incident-item', 'data-testid': 'dreaming-incident-row' },
                h('div', { className: 'sg-dreaming-incident-meta' },
                  h('span', { className: 'sg-dreaming-incident-tag' + (isBudget ? '' : ' is-error') }, isBudget ? '额度用完' : (item.category || '未完成')),
                  h('span', { className: 'sg-dreaming-incident-time' }, formatDreamingIncidentTime(item.at))),
                h('p', { className: 'sg-dreaming-incident-summary' }, item.summary || '运行异常'))
            })))
      }
      const renderChangesNums = (compact = false) => h('div', { className: 'sg-dreaming-nums', 'aria-label': '本次 Dreaming 改动' },
        h('span', { className: 'sg-dreaming-num edit', title: '修改 Event' }, h('span', { className: 'sg-dreaming-ico', 'aria-hidden': 'true' }, '✎'), h('b', null, changes.editedEvents), compact ? null : h('small', null, '修改 Event')),
        h('span', { className: 'sg-dreaming-num del', title: '删除 Event' }, h('span', { className: 'sg-dreaming-ico', 'aria-hidden': 'true' }, '✕'), h('b', null, changes.deletedEvents), compact ? null : h('small', null, '删除 Event')),
        h('span', { className: 'sg-dreaming-num exp', title: '提取经验' }, h('span', { className: 'sg-dreaming-ico', 'aria-hidden': 'true' }, '✦'), h('b', null, changes.experiences), compact ? null : h('small', null, '提取经验')))
      const renderSettings = (content, action = null) => h('section', { className: 'sg-settings-panel sg-dreaming-setting', 'aria-label': 'Dreaming' },
        h('div', { className: 'sg-dreaming-setting-head' },
          h('span', { className: 'sg-dreaming-setting-icon', 'aria-hidden': 'true' }, '☾'),
          h('h3', { className: 'sg-dreaming-setting-title' }, 'Dreaming'), action),
        content,
        renderPrefsSection(),
        renderIncidentsSection())
      const feedback = error ? h('p', { className: 'sg-dreaming-failure', role: 'alert' }, error,
        h('button', { type: 'button', className: 'sg-dreaming-retry', disabled: !!busy, onClick: () => control('refresh') }, settings ? '刷新状态' : '重试')) : null
      const toastMessage = toast ? h('p', { className: 'sg-dreaming-toast', role: 'status', 'aria-live': 'polite' }, toast) : null
      const styles = h('style', null, DREAMING_STYLES)
      const showStopDialog = (event) => { stopTrigger.current = event.currentTarget; setConfirmStop(true) }
      const stopConfirmation = confirmStop ? h('div', { className: 'sg-import-overlay', role: 'presentation' }, h('section', { ref: stopDialog, className: 'sg-dlg', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'sg-stop-title', 'aria-describedby': 'sg-stop-copy' },
        h('h3', { id: 'sg-stop-title' }, '终止本轮 Dreaming？'),
        renderChangesNums(true),
        h('p', { id: 'sg-stop-copy' }, '已修改的事件与经验会保留；未处理部分下次继续。'),
        h('div', { className: 'sg-dlg-acts' }, h('button', { type: 'button', className: 'sg-btn ghost', disabled: busy, onClick: () => setConfirmStop(false) }, '继续 Dreaming'), h('button', { type: 'button', className: 'sg-btn danger', disabled: busy, onClick: async () => { await control('terminate'); setConfirmStop(false) } }, '终止')))) : null
      const stoppedByBudget = !outstanding && ((run?.status === 'terminated' && run?.pauseReason === 'budget') || usage.budgetExceeded)
      const stoppedByError = !outstanding && run?.status === 'terminated' && run?.pauseReason === 'error'
      const failureInfo = stoppedByError ? describeDreamingFailure(run?.reason, lastFailureCategory) : null
      const errorDismissStorageKey = namespace ? 'sg.dreaming.dismiss:' + namespace : ''
      const errorDismissToken = run?.id || ''
      const alreadyDismissedError = Boolean(errorDismissToken && (dismissedErrorKey === errorDismissToken || (typeof window !== 'undefined' && errorDismissStorageKey && window.localStorage?.getItem(errorDismissStorageKey) === errorDismissToken)))
      const showOverviewAttention = stoppedByError && needsAttention && !alreadyDismissedError
      const budgetDismissStorageKey = namespace ? 'sg.dreaming.dismissBudget:' + namespace : ''
      const budgetDismissToken = budgetAdvisory?.shouldSuggestIncrease ? (String(budgetAdvisory.currentBudget || 0) + ':' + String(budgetAdvisory.recentExhaustedDays || 0)) : ''
      const alreadyDismissedBudget = Boolean(budgetDismissToken && (dismissedBudgetKey === budgetDismissToken || (typeof window !== 'undefined' && budgetDismissStorageKey && window.localStorage?.getItem(budgetDismissStorageKey) === budgetDismissToken)))
      const showOverviewBudget = !outstanding && !showOverviewAttention && Boolean(budgetAdvisory?.shouldSuggestIncrease) && !alreadyDismissedBudget
      const dismissAttention = () => {
        if (!errorDismissToken) return
        setDismissedErrorKey(errorDismissToken)
        try { if (errorDismissStorageKey) window.localStorage?.setItem(errorDismissStorageKey, errorDismissToken) } catch {}
      }
      const dismissBudgetTip = () => {
        if (!budgetDismissToken) return
        setDismissedBudgetKey(budgetDismissToken)
        try { if (budgetDismissStorageKey) window.localStorage?.setItem(budgetDismissStorageKey, budgetDismissToken) } catch {}
      }
      if (!settings) {
        const quiet = (name, label, onClick, options = {}) => h('button', { type: 'button', className: 'sg-dreaming-quiet' + (options.iconOnly ? ' sg-dreaming-icon' : options.read ? ' sg-dreaming-read' : ''),
          disabled: Boolean(busy && !options.read) || options.disabled, onClick, 'aria-label': label, title: options.title || (options.iconOnly ? label : undefined) },
        h(DreamingMark, { name }), options.iconOnly ? null : label)
        const state = running ? (phaseShort ? 'Dreaming · ' + phaseShort : 'Dreaming 运行中') : pausing ? '正在暂停' : sessionArchived ? '会话已归档' : 'Dreaming 已暂停'
        const letterButton = letterDates.length ? quiet('mail', '读来信', () => setLetterDate(letterDates[0]), { read: true }) : null
        const changesButton = hasSnapshots ? quiet('undo', changesLabel, () => setChangesOpen(true), { read: true }) : null
        const inlineSecondary = !outstanding ? (letterButton || changesButton) : null
        const stackedLinks = outstanding
          ? [letterButton, changesButton].filter(Boolean)
          : (letterButton && changesButton ? [changesButton] : [])
        return h(React.Fragment, null, stopConfirmation ? styles : null,
          h('div', { className: 'sg-ov-dreaming', 'data-testid': 'overview-dreaming' },
            h('div', { className: 'sg-ov-dreaming-row' },
              h('div', { className: 'sg-ov-dreaming-controls' + (outstanding ? ' is-active' : '') },
                outstanding ? h(React.Fragment, null,
                  quiet('moon', state, openSession, { disabled: !run.sessionId || !onOpenDreamingSession }),
                  h('span', { className: 'sg-ov-dreaming-btns' },
                    running ? quiet('pause', '暂停 Dreaming', () => control('pause'), { iconOnly: true }) : null,
                    paused && !run.replanRequired ? quiet('resume', '继续 Dreaming', () => control('resume'), {
                      iconOnly: true,
                      disabled: sessionArchived || !workspaceAvailable,
                      title: sessionArchived ? '会话已归档，请先在侧栏取消归档' : !workspaceAvailable ? '工作区目录不存在' : '继续 Dreaming',
                    }) : null,
                    quiet('stop', '终止 Dreaming', showStopDialog, { iconOnly: true })))
                  : quiet('moon', busy === 'start' ? '正在启动…' : '启动 Dreaming', () => control('start'), {
                    disabled: !available || !statusReady || !workspaceAvailable,
                    title: !workspaceAvailable ? (workspaceUnavailableReason || '工作区目录不存在') : undefined,
                  })),
              inlineSecondary),
            stackedLinks.length ? h('div', { className: 'sg-ov-dreaming-links' }, ...stackedLinks) : null,
            run?.replanRequired ? h('p', { className: 'sg-dreaming-failure' }, '请终止本轮 Dreaming 后重新开始。') : null,
            paused && sessionArchived ? h('p', { className: 'sg-dreaming-failure' }, effectiveReason) : null,
            !workspaceAvailable ? h('p', { className: 'sg-dreaming-failure' }, workspaceUnavailableReason || '工作区目录不存在，无法运行 Dreaming。请先重新打开对应目录。') : null,
            showOverviewAttention ? h('div', { className: 'sg-ov-dreaming-pill', 'data-testid': 'overview-dreaming-alert', role: 'status' },
              h('span', { className: 'sg-ov-dreaming-pill-copy' },
                h('i', { className: 'sg-ov-dreaming-pill-dot', 'aria-hidden': 'true' }),
                h('span', null, failureInfo?.short || '整理连续未完成')),
              onOpenDreamingPage ? h('button', { type: 'button', className: 'sg-ov-dreaming-action', onClick: () => onOpenDreamingPage('overview') }, '去处理 →') : null,
              h('button', { type: 'button', className: 'sg-ov-dreaming-dismiss', 'aria-label': '忽略本次提示', title: '忽略本次提示', onClick: dismissAttention }, '×')) : null,
            showOverviewBudget ? h('div', { className: 'sg-ov-dreaming-pill', 'data-testid': 'overview-dreaming-budget-pill', role: 'status' },
              h('span', { className: 'sg-ov-dreaming-pill-copy' },
                h('i', { className: 'sg-ov-dreaming-pill-dot', 'aria-hidden': 'true' }),
                h('span', null, '近期额度多次用满')),
              onOpenDreamingPage ? h('button', { type: 'button', className: 'sg-ov-dreaming-action', onClick: () => onOpenDreamingPage('overview') }, '调高上限 →') : null,
              h('button', { type: 'button', className: 'sg-ov-dreaming-dismiss', 'aria-label': '忽略本次建议', title: '忽略本次建议', onClick: dismissBudgetTip }, '×')) : null,
            toastMessage, feedback),
          letterDate ? h(DreamingLetterModal, { namespace, dates: letterDates, date: letterDate, onDate: setLetterDate, onClose: () => setLetterDate(''), onDirectoryChanged }) : null,
          changesModal,
          stopConfirmation)
      }
      if (!outstanding) return renderSettings(h(React.Fragment, null, styles,
        !workspaceAvailable
          ? h('p', { className: 'sg-dreaming-workspace-warn', role: 'status' }, workspaceUnavailableReason || '工作区目录不存在，无法运行 Dreaming。请先重新打开对应目录。')
          : workspaceUnavailableReason
            ? h('p', { className: 'sg-dreaming-reason', role: 'status' }, workspaceUnavailableReason)
            : null,
        stoppedByError ? h('div', { className: 'sg-dreaming-notice is-error', 'data-testid': 'stratagate-dreaming-last-error', role: 'status' },
          h('div', { className: 'sg-dreaming-notice-row' },
            h('div', { className: 'sg-dreaming-notice-copy' },
              h('strong', null, failureInfo?.title || '上次整理未完成'),
              h('p', null, failureInfo?.guidance || '已完成改动已保留；可先点「立即重试」。'),
              run?.reason ? h('span', { className: 'sg-dreaming-notice-cause' }, '原因：' + run.reason) : null),
            h('div', { className: 'sg-dreaming-notice-acts' },
              h('button', {
                type: 'button',
                className: 'sg-dreaming-notice-btn',
                'data-testid': 'stratagate-dreaming-retry-btn',
                disabled: Boolean(busy) || !available || !statusReady || !workspaceAvailable,
                onClick: () => control('start'),
              }, busy === 'start' ? '正在启动…' : '立即重试'),
              h('button', {
                type: 'button',
                className: 'sg-dreaming-notice-btn ghost',
                'data-testid': 'stratagate-dreaming-copy-diag',
                onClick: copyDiagnostic,
              }, copiedDiag ? '✓ 已复制' : '复制排查信息')))) : null,
        !stoppedByError && stoppedByBudget ? h('div', { className: 'sg-dreaming-notice', 'data-testid': 'stratagate-dreaming-last-budget', role: 'status' },
          h('strong', null, '今日额度已用完 · 明日零点继续'),
          h('p', null, run?.reason || '已保存当前进度与水位线，明日本地零点后自动开启新一轮继续整理，也可在下方调高每日上限。')) : null,
        run?.sessionId || hasSnapshots ? h('div', { className: 'sg-dreaming-done-actions' },
          run?.sessionId ? h('button', { type: 'button', className: 'sg-dreaming-open-letter', disabled: Boolean(busy), onClick: openSession }, '上次记录') : null,
          hasSnapshots ? h('button', { type: 'button', className: 'sg-dreaming-open-letter', 'data-testid': 'stratagate-dreaming-changes-btn', disabled: Boolean(busy), onClick: () => setChangesOpen(true) }, changesLabel) : null) : null,
        changesModal,
        toastMessage, feedback),
        h('div', { className: 'sg-dreaming-setting-actions' },
          h('button', { type: 'button', className: 'sg-save-button sg-dreaming-setting-start', disabled: !!busy || !available || !statusReady || !workspaceAvailable, onClick: () => control('start') },
            busy === 'start' ? '正在启动…' : '启动 Dreaming', h('span', { 'aria-hidden': 'true' }, '→'))))
      const warnReason = sessionArchived || run?.pauseReason === 'blocked' || run?.pauseReason === 'workspace_missing' || run?.pauseReason === 'error' || run?.pauseReason === 'budget'
      const progressCard = h('aside', { className: 'sg-dreaming ' + (running ? 'running' : 'resting'), 'aria-label': 'Dreaming', 'data-testid': 'stratagate-dreaming' },
        styles,
        toastMessage,
        h('div', { className: 'sg-dreaming-row' },
          h('div', { className: 'sg-dreaming-copy', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'sg-dreaming-state-pill ' + (running ? 'running' : 'paused') },
              h('i', { className: 'sg-dreaming-state-dot', 'aria-hidden': 'true' }),
              running ? run.waitingForProjection ? 'Dreaming 正在准备…' : '☾ Dreaming 运行中' : pausing ? '⏸ 正在暂停…' : sessionArchived ? '⏸ 会话已归档' : '⏸ 已暂停'),
            run.activity ? h('span', null, run.activity) : null),
          h('div', { className: 'sg-dreaming-actions' },
            running || pausing ? h('button', { type: 'button', disabled: busy || pausing, onClick: () => control('pause') }, pausing ? '正在暂停…' : '暂停') : null,
            paused && !run.replanRequired ? h('button', {
              type: 'button',
              disabled: Boolean(busy) || sessionArchived || !workspaceAvailable,
              title: sessionArchived ? '会话已归档，请先在侧栏取消归档' : !workspaceAvailable ? '工作区目录不存在' : undefined,
              onClick: () => control('resume'),
            }, '继续') : null,
            h('button', { type: 'button', className: 'sg-dreaming-stop', disabled: busy, onClick: showStopDialog }, '终止'))),
        run.scope === 'memory' && run.phase ? h(DreamingPhaseBar, { phase: run.phase }) : null,
        renderChangesNums(false),
        h('div', { className: 'sg-dreaming-done-actions' },
          h('button', { type: 'button', className: 'sg-dreaming-session', disabled: busy || !run.sessionId, onClick: openSession }, run.sessionId ? '打开会话 ↗' : running || pausing ? '会话准备中…' : '未创建会话'),
          hasSnapshots ? h('button', { type: 'button', className: 'sg-dreaming-open-letter', 'data-testid': 'stratagate-dreaming-changes-btn', disabled: Boolean(busy), onClick: () => setChangesOpen(true) }, changesLabel) : null),
        effectiveReason ? h('p', { className: 'sg-dreaming-reason' + (warnReason ? ' is-warn' : '') }, effectiveReason) : null,
        paused && !workspaceAvailable ? h('p', { className: 'sg-dreaming-reason is-warn' }, workspaceUnavailableReason || '工作区目录不存在，无法运行 Dreaming。请先重新打开对应目录。') : null,
        feedback, changesModal, stopConfirmation)
      return renderSettings(progressCard)
    }

    const MD_BOOKSHELF_STYLES = `
      .sg-long-explorer,.sg-md-shell{--sg-book-moss:color-mix(in srgb,#607f4e 76%,var(--sg-text));--sg-book-moss-deep:color-mix(in srgb,#607f4e 58%,var(--sg-text));--sg-book-moss-soft:color-mix(in srgb,#607f4e 9%,var(--sg-page));--sg-book-ribbon:color-mix(in srgb,#607f4e 28%,var(--sg-text))}
      .sg-long-explorer,.sg-long-explorer .sg-pg-head h2,.sg-md-head-tools,.sg-md-shell,.sg-md-shell button{font-family:var(--sg-sans);font-variant-numeric:tabular-nums}
      .sg-long-explorer .sg-pg-head{margin-bottom:14px}
      .sg-long-explorer .sg-pg-head h2{font:700 22px var(--sg-serif);letter-spacing:0;color:var(--sg-ink)}
      .sg-long-explorer .sg-pg-end{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .sg-md-head-tools{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
      .sg-md-gauge-pill{display:inline-flex;align-items:center;gap:7px;height:29px;padding:0 10px;border-radius:7px;border:1px solid color-mix(in srgb,var(--sg-book-moss) 26%,var(--sg-border));background:var(--sg-book-moss-soft);color:var(--sg-book-moss-deep);font:500 11.5px var(--sg-mono);white-space:nowrap}
      .sg-md-gauge-pill.is-over{border-color:color-mix(in srgb,var(--sg-sand) 34%,var(--sg-border));background:var(--sg-sand-soft);color:var(--sg-sand-deep)}
      .sg-md-gauge-bar{width:30px;height:3.5px;border-radius:99px;background:color-mix(in srgb,var(--sg-text) 10%,var(--sg-page));overflow:hidden;display:inline-flex;flex:0 0 auto}
      .sg-md-gauge-pill.is-over .sg-md-gauge-bar{background:color-mix(in srgb,var(--sg-sand) 24%,var(--sg-page))}
      .sg-md-gauge-fill{height:100%;border-radius:99px;background:var(--sg-book-moss);transition:width .24s ease}
      .sg-md-gauge-pill.is-over .sg-md-gauge-fill{background:var(--sg-sand)}
      .sg-md-head-btn{display:inline-flex;align-items:center;gap:5px;height:29px;padding:0 10px;border-radius:7px;border:1px solid var(--sg-border);background:var(--sg-page);color:var(--sg-text);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:transform .14s cubic-bezier(.22,1,.36,1),border-color .14s ease,color .14s ease,background .14s ease}
      .sg-md-head-btn:hover:not(:disabled){border-color:var(--sg-book-moss);color:var(--sg-book-moss-deep);background:var(--sg-book-moss-soft)}
      .sg-md-head-btn:active:not(:disabled){transform:scale(.96)}
      .sg-md-head-btn:disabled{opacity:.55;cursor:default}
      .sg-md-head-btn svg{flex:0 0 auto;opacity:.82}
      .sg-md-modal-backdrop{position:fixed;inset:0;z-index:2147482050;background:rgba(16,22,18,.44);display:flex;align-items:center;justify-content:center;padding:20px}
      .sg-md-modal-card{width:min(468px,100%);max-height:min(560px,calc(100vh - 40px));overflow:auto;border-radius:14px;background:var(--sg-page);border:1px solid var(--sg-border);box-shadow:0 24px 60px rgba(14,24,18,.24);padding:20px 22px 18px;display:flex;flex-direction:column;gap:12px;font-family:var(--sg-sans);font-variant-numeric:tabular-nums;text-align:left;animation:sg-md-apple-pop .24s cubic-bezier(.22,1.12,.36,1) both}
      .sg-md-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
      .sg-md-modal-title{margin:0;font-size:16px;font-weight:700;color:var(--sg-ink);line-height:1.35}
      .sg-md-modal-close{border:0;background:transparent;color:var(--sg-muted);font-size:18px;line-height:1;padding:2px 4px;cursor:pointer;border-radius:6px}
      .sg-md-modal-close:hover{color:var(--sg-ink);background:color-mix(in srgb,var(--sg-text) 6%,transparent)}
      .sg-md-modal-desc{margin:0;font-size:12.5px;line-height:1.6;color:var(--sg-muted)}
      .sg-md-snap-list{display:flex;flex-direction:column;gap:7px;max-height:260px;overflow-y:auto;padding-right:2px}
      .sg-md-snap-item{display:flex;align-items:center;gap:10px;width:100%;padding:9px 12px;border-radius:10px;border:1px solid var(--sg-border);background:var(--sg-page);color:var(--sg-text);text-align:left;cursor:pointer;transition:border-color .15s ease,background .15s ease}
      .sg-md-snap-item:hover:not(:disabled){border-color:var(--sg-book-moss);background:color-mix(in srgb,var(--sg-book-moss) 5%,var(--sg-page))}
      .sg-md-snap-item.is-selected{border-color:var(--sg-book-moss);background:var(--sg-book-moss-soft);box-shadow:0 0 0 1px color-mix(in srgb,var(--sg-book-moss) 24%,transparent)}
      .sg-md-snap-item:disabled{opacity:.54;cursor:default}
      .sg-md-snap-radio{width:15px;height:15px;border-radius:50%;border:1.5px solid var(--sg-border);flex:0 0 15px;display:grid;place-items:center}
      .sg-md-snap-item.is-selected .sg-md-snap-radio{border-color:var(--sg-book-moss)}
      .sg-md-snap-item.is-selected .sg-md-snap-radio:after{content:"";width:7px;height:7px;border-radius:50%;background:var(--sg-book-moss)}
      .sg-md-snap-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
      .sg-md-snap-label{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--sg-ink)}
      .sg-md-snap-same{padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:500;background:color-mix(in srgb,var(--sg-text) 7%,var(--sg-page));color:var(--sg-muted)}
      .sg-md-snap-time{font-size:11.5px;color:var(--sg-muted)}
      .sg-md-snap-size{flex:0 0 auto;font-size:11.5px;font-weight:600;color:var(--sg-book-moss-deep);padding:2px 8px;border-radius:999px;background:var(--sg-book-moss-soft)}
      .sg-md-modal-err{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--sg-danger) 9%,var(--sg-page));color:var(--sg-danger);font-size:12px}
      .sg-md-modal-acts{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:4px;padding-top:12px;border-top:1px solid var(--sg-hair)}
      .sg-md-modal-cancel{padding:7px 14px;border-radius:8px;border:1px solid var(--sg-border);background:var(--sg-page);color:var(--sg-text);font-size:12.5px;font-weight:600;cursor:pointer}
      .sg-md-modal-cancel:hover:not(:disabled){border-color:var(--sg-ink)}
      .sg-long-explorer .sg-md-modal-confirm,.sg-md-shell .sg-md-modal-confirm{padding:7px 15px;border-radius:8px;border:0;background:var(--sg-book-moss);color:var(--sg-page);font-size:12.5px;font-weight:600;cursor:pointer}
      .sg-long-explorer .sg-md-modal-confirm:hover:not(:disabled),.sg-md-shell .sg-md-modal-confirm:hover:not(:disabled){background:var(--sg-book-moss-deep);color:var(--sg-page)}
      .sg-long-explorer .sg-md-modal-confirm:disabled,.sg-md-shell .sg-md-modal-confirm:disabled{opacity:.5;cursor:default;color:var(--sg-page)}
      .sg-md-inline-tools{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin:0 0 10px}
      .sg-md-action-note{margin:0 0 10px;padding:7px 12px;border-radius:8px;background:var(--sg-book-moss-soft);border:1px solid color-mix(in srgb,var(--sg-book-moss) 26%,var(--sg-border));font-size:12px;color:var(--sg-text)}
      .sg-md-action-note.error{background:color-mix(in srgb,var(--sg-danger) 8%,var(--sg-page));color:var(--sg-danger);border-color:color-mix(in srgb,var(--sg-danger) 32%,var(--sg-border))}
      .sg-md-review-note{margin:0 0 12px;padding:8px 12px;border:1px solid color-mix(in srgb,var(--sg-sand) 38%,var(--sg-border));border-radius:8px;background:var(--sg-sand-soft);color:var(--sg-sand-deep);font-size:12px;line-height:1.55}
      /* ================= OLIVE MOSS LINEN BOOK + APPLE FLUID STAGE ================= */
      .sg-md-shell{position:relative;display:flex;flex-direction:column}
      .sg-md-hardcover{position:relative;z-index:3;padding:2px 2.5px 5px 2.5px;border-radius:9px;background:color-mix(in srgb,#607f4e 24%,var(--sg-border));border:1px solid color-mix(in srgb,#607f4e 32%,var(--sg-border));box-shadow:0 4px 14px color-mix(in srgb,var(--sg-text) 4%,transparent)}
      .sg-md-paper-stage{position:relative;min-height:416px;background:var(--sg-page);border:1px solid color-mix(in srgb,#607f4e 24%,var(--sg-border));border-radius:6px;box-shadow:0 2px 0 -1px var(--sg-page),0 3px 0 -1px color-mix(in srgb,#607f4e 26%,var(--sg-border));overflow:visible}
      .sg-md-paper-stage.is-animating{overflow:hidden}
      .sg-md-ribbon{position:absolute;top:-1px;right:22px;width:15px;height:30px;color:var(--sg-book-moss);z-index:35;pointer-events:none;filter:drop-shadow(0 1px 2px rgba(0,0,0,.09))}
      .sg-md-view-layer{position:relative;background:var(--sg-page);border-radius:5px;will-change:transform,opacity,clip-path}
      .sg-md-view-layer.is-overlay{position:absolute;inset:0;overflow:hidden}
      .sg-md-view-layer.is-inactive{pointer-events:none}
      .sg-md-scrim{position:absolute;inset:0;border-radius:5px;background:#141c17;opacity:0;pointer-events:none;z-index:12;will-change:opacity}
      .sg-md-reader-shadow-host{position:relative;z-index:18}
      .sg-md-reader-shadow-host.is-overlay{position:absolute;inset:0;pointer-events:none}
      .sg-md-reader-shadow-host.has-shadow > .sg-md-view-layer{box-shadow:inset 0 0 0 1px var(--sg-border)}
      .sg-md-reader-shadow-host.is-overlay > .sg-md-view-layer{pointer-events:auto}
      .sg-md-reader-shadow-host.is-overlay > .sg-md-view-layer.is-inactive{pointer-events:none}
      /* Level 1: Balanced 2-Page Open Book TOC (Center spine crease ONLY here!) */
      .sg-md-spread{display:grid;grid-template-columns:1fr 1fr;min-height:416px;position:relative;border-radius:5px;background:var(--sg-page)}
      .sg-md-spread:after{content:"";position:absolute;top:0;bottom:0;left:50%;width:28px;transform:translateX(-50%);background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,var(--sg-text) 3.5%,transparent) 47%,color-mix(in srgb,var(--sg-text) 10%,var(--sg-page)) 50%,color-mix(in srgb,var(--sg-text) 2.5%,transparent) 53%,transparent 100%);pointer-events:none;z-index:3}
      .sg-md-leaf{padding:18px 32px 14px;display:flex;flex-direction:column;min-width:0}
      .sg-md-leaf.is-left{padding-right:36px}
      .sg-md-leaf.is-right{padding-left:36px}
      .sg-md-leaf-hdr{display:flex;align-items:center;justify-content:space-between;min-height:30px;padding-bottom:9px;margin-bottom:12px;border-bottom:1px solid var(--sg-hair)}
      .sg-md-leaf.is-right .sg-md-leaf-hdr{padding-right:26px}
      .sg-md-leaf-hdr h3{margin:0;font:700 15px var(--sg-serif);letter-spacing:.38em;padding-left:.38em;color:var(--sg-ink)}
      .sg-md-leaf-hdr span{color:var(--sg-muted);font:500 11.5px var(--sg-mono)}
      .sg-md-leaf-hdr.is-spacer h3{visibility:hidden}
      .sg-md-ch-grp{margin-bottom:12px}
      .sg-md-ch-grp:last-of-type{margin-bottom:10px}
      .sg-md-ch-row{display:flex;align-items:baseline;gap:9px;width:100%;padding:3.5px 10px;margin:0 -10px 3px;border:0;border-radius:7px;background:transparent;text-align:left;cursor:pointer;transition:background .16s ease,transform .18s cubic-bezier(.22,1,.36,1)}
      .sg-md-ch-row:hover:not(:disabled){background:var(--sg-book-moss-soft)}
      .sg-md-ch-row:active:not(:disabled){transform:scale(.985);background:color-mix(in srgb,var(--sg-book-moss) 15%,var(--sg-page))}
      .sg-md-ch-row:disabled{cursor:default;opacity:.7}
      .sg-md-ch-ord{font-size:12px;font-weight:600;color:var(--sg-book-moss);white-space:nowrap;flex:0 0 auto}
      .sg-md-ch-name{font-size:14px;font-weight:700;color:var(--sg-ink);flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .sg-md-sec-btn{display:flex;align-items:baseline;gap:8px;width:100%;padding:4px 10px 4px 14px;margin:0 -10px;border:0;border-radius:7px;background:transparent;text-align:left;cursor:pointer;color:var(--sg-text);font-size:13px;line-height:1.48;transition:background .16s ease,color .16s ease,transform .2s cubic-bezier(.22,1,.36,1)}
      .sg-md-sec-btn:hover{background:var(--sg-book-moss-soft);color:var(--sg-book-moss-deep);transform:translateX(3px)}
      .sg-md-sec-btn:active{transform:scale(.982) translateX(2px);background:color-mix(in srgb,var(--sg-book-moss) 15%,var(--sg-page))}
      .sg-md-sec-btn.is-last{background:var(--sg-book-moss-soft);color:var(--sg-book-moss-deep);font-weight:600}
      .sg-md-sec-num{font:500 11.5px var(--sg-mono);color:var(--sg-muted);min-width:24px;flex:0 0 auto}
      .sg-md-sec-title{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .sg-md-toc-badge{flex:0 0 auto;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--sg-text) 5%,transparent);font:400 10.5px/1.55 var(--sg-sans);color:var(--sg-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
      .sg-md-sec-btn.is-last .sg-md-toc-badge{background:color-mix(in srgb,var(--sg-book-moss) 16%,transparent);color:var(--sg-book-moss-deep);font-weight:550}
      .sg-md-sec-arrow{margin-left:auto;padding-left:6px;font-size:11.5px;color:var(--sg-book-moss-deep);opacity:0;flex:0 0 auto;transition:opacity .16s ease,transform .16s ease}
      .sg-md-sec-btn:hover .sg-md-sec-arrow,.sg-md-sec-btn.is-last .sg-md-sec-arrow{opacity:.72;transform:translateX(2px)}
      .sg-md-leaf-foot{margin-top:auto;padding-top:10px;border-top:1px solid var(--sg-hair);display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px;font-size:11.5px;line-height:1.3;color:var(--sg-muted)}
      .sg-md-empty-spread{display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:8px;min-height:416px;padding:40px 24px;color:var(--sg-muted)}
      .sg-md-empty-spread h4{margin:0;font-size:16px;font-weight:700;color:var(--sg-ink)}
      .sg-md-empty-spread p{margin:0;max-width:44ch;font-size:13px;line-height:1.65}
      /* Level 2: Pure Single-Column Chapter Reader (ZERO center line!) */
      .sg-md-reader-wrap{min-height:416px;display:flex;flex-direction:column;background:var(--sg-page);border-radius:5px}
      .sg-md-open-hdr{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 54px 10px 22px;border-bottom:1px solid var(--sg-hair)}
      .sg-md-open-hdr-l{display:flex;align-items:center;gap:10px;min-width:0;flex:1}
      .sg-md-back-btn{display:inline-flex;align-items:center;gap:5px;padding:5px 12px;border-radius:7px;border:1px solid color-mix(in srgb,var(--sg-book-moss) 32%,var(--sg-border));background:var(--sg-page);color:var(--sg-book-moss-deep);font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;flex:0 0 auto;transition:background .15s ease,transform .18s cubic-bezier(.22,1,.36,1)}
      .sg-md-back-btn:hover{background:var(--sg-book-moss-soft)}
      .sg-md-back-btn:active{transform:scale(.95)}
      .sg-md-open-crumb{font-size:13px;font-weight:600;color:var(--sg-muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .sg-md-pill-track-wrap{position:relative;padding:7px 22px;border-bottom:1px solid var(--sg-hair);overflow-x:auto;scrollbar-width:none;mask-image:linear-gradient(to right,#000 calc(100% - 26px),transparent 100%);-webkit-mask-image:linear-gradient(to right,#000 calc(100% - 26px),transparent 100%)}
      .sg-md-pill-track-wrap::-webkit-scrollbar{display:none}
      .sg-md-pill-track{position:relative;display:inline-flex;align-items:center;gap:3px;padding:3px;border-radius:999px;background:var(--sg-sheet)}
      .sg-md-pill-slider{position:absolute;top:3px;bottom:3px;left:0;border-radius:999px;background:var(--sg-book-moss);box-shadow:0 2px 6px color-mix(in srgb,var(--sg-book-moss) 22%,transparent);z-index:1;pointer-events:none;will-change:transform,width}
      .sg-md-open-pill{position:relative;z-index:2;display:inline-flex;align-items:baseline;gap:4px;padding:3.5px 10px;border-radius:999px;border:0;background:transparent;color:var(--sg-muted);font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:color .18s ease}
      .sg-md-open-pill:hover{color:var(--sg-ink)}
      .sg-md-open-pill.is-active{color:var(--sg-page);font-weight:600}
      .sg-md-open-pill.is-static-active{background:var(--sg-book-moss);color:var(--sg-page);font-weight:600;box-shadow:0 2px 6px color-mix(in srgb,var(--sg-book-moss) 22%,transparent)}
      .sg-md-open-body{max-width:780px;margin:0 auto;padding:16px 28px 14px;width:100%;flex:1;display:flex;flex-direction:column;will-change:transform,opacity}
      .sg-md-open-body.is-slide-next{animation:sg-md-glide-next .28s cubic-bezier(.22,1,.36,1) both}
      .sg-md-open-body.is-slide-prev{animation:sg-md-glide-prev .28s cubic-bezier(.22,1,.36,1) both}
      @keyframes sg-md-glide-next{0%{opacity:0;transform:translateX(20px)}100%{opacity:1;transform:translateX(0)}}
      @keyframes sg-md-glide-prev{0%{opacity:0;transform:translateX(-20px)}100%{opacity:1;transform:translateX(0)}}
      .sg-md-reader-eyebrow{font-size:12px;font-weight:600;color:var(--sg-book-moss)}
      .sg-md-reader-title{margin:3px 0 13px;font-size:19.5px;line-height:1.35;font-weight:700;color:var(--sg-ink)}
      .sg-md-reader-desc{margin:0 0 15px;padding:9px 14px;border-left:3px solid var(--sg-book-moss);border-radius:0 7px 7px 0;background:var(--sg-book-moss-soft);color:var(--sg-muted);font-size:13px;line-height:1.68}
      .sg-md-prose{display:flex;flex-direction:column;gap:12px;font-size:13.5px;line-height:1.86;color:var(--sg-text);overflow-wrap:anywhere}
      .sg-md-prose p{margin:0}
      .sg-md-prose ul{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:8px}
      .sg-md-prose li{margin:0}
      .sg-md-prose h4{margin:6px 0 0;font-size:14.5px;line-height:1.45;font-weight:700;color:var(--sg-ink)}
      .sg-md-prose blockquote{margin:0;padding:8px 13px;border-left:2.5px solid var(--sg-book-moss);background:var(--sg-sheet);color:var(--sg-muted);font-size:13px;border-radius:0 6px 6px 0}
      .sg-md-block-wrap{display:flex;flex-direction:column}
      .sg-md-cite-badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:19px;margin:0 2px;padding:0 5px;border:1px solid color-mix(in srgb,var(--sg-book-moss) 36%,var(--sg-border));border-radius:5px;background:var(--sg-book-moss-soft);color:var(--sg-book-moss-deep);font-size:11px;font-weight:600;line-height:1;vertical-align:1px;cursor:pointer;transition:transform .16s cubic-bezier(.22,1,.36,1),background .14s ease,border-color .14s ease,color .14s ease}
      .sg-md-cite-badge:active{transform:scale(.9)}
      .sg-md-cite-badge:hover,.sg-md-cite-badge.is-open{background:var(--sg-book-moss);border-color:var(--sg-book-moss);color:var(--sg-page)}
      .sg-md-cite-bubble{position:relative;margin:9px 0 10px;padding:12px 15px;border:1.5px solid var(--sg-book-moss);border-radius:12px;background:var(--sg-page);box-shadow:0 10px 24px color-mix(in srgb,var(--sg-text) 10%,transparent);transform-origin:28px top;animation:sg-md-apple-pop .34s cubic-bezier(.22,1.18,.36,1) both}
      .sg-md-cite-bubble:before{content:"";position:absolute;top:-6.5px;left:24px;width:11px;height:11px;background:var(--sg-page);border-left:1.5px solid var(--sg-book-moss);border-top:1.5px solid var(--sg-book-moss);transform:rotate(45deg)}
      @keyframes sg-md-apple-pop{0%{opacity:0;transform:translateY(-6px) scale(.94)}100%{opacity:1;transform:translateY(0) scale(1)}}
      .sg-md-cite-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px;font-size:11.5px;color:var(--sg-muted)}
      .sg-md-cite-card-tag{padding:1px 7px;border-radius:5px;background:var(--sg-book-moss);color:var(--sg-page);font-size:11px;font-weight:600}
      .sg-md-cite-card-id{font-size:11px;color:var(--sg-muted)}
      .sg-md-cite-card-date{margin-left:auto;font-size:11px;color:var(--sg-muted)}
      .sg-md-cite-card-close{border:0;background:transparent;color:var(--sg-muted);font-size:16px;line-height:1;padding:0 4px;cursor:pointer}
      .sg-md-cite-card-close:hover{color:var(--sg-ink)}
      .sg-md-cite-card-title{margin:0 0 4px;font-size:13.5px;line-height:1.45;font-weight:700;color:var(--sg-ink)}
      .sg-md-cite-card-sum{margin:0 0 9px;font-size:12px;line-height:1.65;color:var(--sg-muted);overflow-wrap:anywhere}
      .sg-md-cite-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
      .sg-md-cite-open-btn{border:0;background:transparent;padding:0;color:var(--sg-book-moss-deep);font-size:12px;font-weight:600;cursor:pointer}
      .sg-md-cite-open-btn:hover{text-decoration:underline;text-underline-offset:3px}
      .sg-md-pager{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:auto;padding-top:20px;border-top:1px solid var(--sg-hair)}
      .sg-md-pager-btn{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border:1px solid var(--sg-border);border-radius:7px;background:var(--sg-page);color:var(--sg-ink);font-size:12px;font-weight:500;cursor:pointer;max-width:250px;transition:border-color .14s ease,color .14s ease,background .14s ease,transform .16s cubic-bezier(.22,1,.36,1)}
      .sg-md-pager-btn:hover{border-color:var(--sg-book-moss);color:var(--sg-book-moss-deep);background:var(--sg-book-moss-soft)}
      .sg-md-pager-btn:active{transform:scale(.96)}
      .sg-md-pager-btn span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .sg-md-folio{text-align:center;font-size:11.5px;color:var(--sg-muted)}
      /* ================= OPTION 2: FLAT ROUND-6 EDITORIAL DESK + SAPPHIRE MOON-PHASE DIAL ================= */
      .sg-pipe-wrap{position:relative;margin-top:12px}
      .sg-pipe-stage{position:relative;border-radius:12px;border:1px solid var(--sg-border);background:var(--sg-sheet);padding:13px 16px;display:grid;grid-template-columns:minmax(340px,1.42fr) 82px 168px 106px;align-items:center}
      /* 1) Clean 2-Layer Archival Slip Tray */
      .sg-crate-wrap{position:relative;min-width:0}
      .sg-crate-box{position:relative;min-height:94px;border-radius:9px;background:var(--sg-page);border:1px solid var(--sg-border);padding:12px 12px 10px;display:flex;align-items:center;justify-content:center}
      .sg-crate-tag{position:absolute;top:-10px;left:14px;z-index:12;display:inline-flex;align-items:center;gap:5px;padding:1.5px 9px;border-radius:999px;background:var(--sg-page);border:1px solid var(--sg-border);font-size:10.5px;font-weight:700;color:var(--sg-ink);cursor:default}
      .sg-crate-tag.is-clickable{cursor:pointer;transition:border-color .15s ease,transform .16s cubic-bezier(.22,1,.36,1)}
      .sg-crate-tag.is-clickable:hover{border-color:var(--sg-book-moss);transform:translateY(-1px)}
      .sg-crate-tag.is-clickable:active{transform:scale(.96)}
      .sg-crate-tag-sep{opacity:.45}
      .sg-crate-pin{display:inline-flex;align-items:center;justify-content:center;font-weight:700;color:var(--sg-sand-deep)}
      .sg-crate-pin.is-empty{color:var(--sg-book-moss)}
      .sg-crate-more-btn{position:absolute;top:-10px;right:14px;z-index:12;padding:1.5px 8px;border-radius:999px;background:var(--sg-page);border:1px solid var(--sg-border);font-size:10.5px;font-weight:600;color:var(--sg-muted);cursor:pointer;transition:border-color .15s ease,color .15s ease}
      .sg-crate-more-btn:hover{border-color:var(--sg-book-moss);color:var(--sg-book-moss-deep)}
      .sg-crate-cards{width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;align-items:center}
      .sg-crate-cards.is-few{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
      .sg-crate-note{background:var(--sg-sheet);border:1px solid var(--sg-border);border-radius:8px;padding:8px 10px;min-height:74px;display:flex;flex-direction:column;justify-content:space-between;gap:5px;text-align:left;cursor:pointer;transition:transform .22s cubic-bezier(.22,1.2,.36,1),box-shadow .18s ease,border-color .16s ease,background .16s ease}
      .sg-crate-note:hover{transform:translateY(-3px);background:var(--sg-page);border-color:var(--sg-book-moss);box-shadow:0 6px 14px color-mix(in srgb,var(--sg-text) 8%,transparent);z-index:8}
      .sg-crate-note:active{transform:translateY(-1px) scale(.985)}
      .sg-crate-note-meta{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:9.5px;color:var(--sg-muted);white-space:nowrap}
      .sg-crate-note-rule{width:14px;height:2px;border-radius:2px;flex:0 0 14px;opacity:.85}
      .sg-crate-note-txt{font-size:11px;font-weight:600;line-height:1.38;color:var(--sg-ink);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .sg-crate-empty-seal{display:inline-flex;align-items:center;gap:12px;padding:4px 8px;border:0;border-radius:8px;background:transparent}
      .sg-crate-wax-seal{width:32px;height:32px;border-radius:50%;flex:0 0 32px;background:var(--sg-book-moss-soft);border:1.2px solid color-mix(in srgb,var(--sg-book-moss) 36%,var(--sg-border));color:var(--sg-book-moss-deep);display:flex;align-items:center;justify-content:center}
      .sg-crate-wax-seal svg{display:block}
      .sg-crate-empty-copy{display:flex;flex-direction:column;gap:2px;text-align:left}
      .sg-crate-empty-copy strong{font-size:12.5px;font-weight:700;color:var(--sg-ink)}
      .sg-crate-empty-copy span{font-size:11px;color:var(--sg-muted)}
      .sg-crate-drawer{margin-top:10px;padding:13px 16px;border:1px solid var(--sg-border);border-radius:12px;background:var(--sg-page);box-shadow:0 6px 18px color-mix(in srgb,var(--sg-text) 6%,transparent)}
      .sg-crate-drawer-hdr{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--sg-hair);font-size:12.5px;font-weight:600;color:var(--sg-ink)}
      .sg-crate-drawer-close{border:1px solid var(--sg-border);border-radius:6px;background:var(--sg-page);color:var(--sg-muted);padding:3px 10px;font-size:11.5px;cursor:pointer}
      .sg-crate-drawer-close:hover{border-color:var(--sg-book-moss);color:var(--sg-book-moss-deep)}
      /* 2) Precision Architectural Flow Conduit */
      .sg-pipe-belt{min-width:0;display:flex;align-items:center;justify-content:center}
      .sg-pipe-belt svg{width:100%;height:56px;overflow:visible;display:block}
      /* 3) Braun / Apple Watch Sapphire Moon-Phase Horology Instrument */
      .sg-orb-wrap{position:relative;display:flex;flex-direction:column;align-items:center;gap:8px;z-index:20}
      .sg-orb-ring-box{position:relative;width:86px;height:86px;border-radius:50%;border:1px solid color-mix(in srgb,var(--sg-text) 14%,var(--sg-page));padding:0;background:linear-gradient(145deg,var(--sg-page),color-mix(in srgb,#9e9c90 14%,var(--sg-page)));box-shadow:0 8px 20px color-mix(in srgb,var(--sg-text) 9%,transparent),inset 0 1px 2px color-mix(in srgb,#ffffff 90%,transparent);display:grid;place-items:center;cursor:pointer;transition:transform .24s cubic-bezier(.22,1.25,.36,1),box-shadow .22s ease}
      .sg-orb-ring-box:hover{transform:scale(1.04);box-shadow:0 11px 24px color-mix(in srgb,var(--sg-text) 13%,transparent)}
      .sg-orb-ring-box:active{transform:scale(.96)}
      .sg-orb-ring-svg{position:absolute;inset:0;width:84px;height:84px;pointer-events:none}
      .sg-orb-core{width:60px;height:60px;border-radius:50%;background:radial-gradient(circle at 32% 28%,#283b59 0%,#152136 66%,#0c1423 100%);border:1px solid rgba(255,255,255,.14);box-shadow:inset 0 2px 6px rgba(130,174,255,.26),inset 0 -4px 8px rgba(0,0,0,.55);display:grid;place-items:center;transition:box-shadow .22s ease,transform .24s cubic-bezier(.22,1.25,.36,1)}
      .sg-pipe-wrap.is-running .sg-orb-core{background:radial-gradient(circle at 32% 28%,#3b5ea8 0%,#1f3970 65%,#112246 100%);box-shadow:inset 0 2px 8px rgba(176,208,255,.42),0 0 0 5px rgba(54,89,212,.16);animation:sg-orb-breathe 2.6s ease-in-out infinite}
      .sg-pipe-wrap.is-paused .sg-orb-core{background:radial-gradient(circle at 32% 28%,#4c3b22 0%,#2d2213 68%,#1a140b 100%);border-color:rgba(236,192,110,.32)}
      .sg-orb-attention-dot{position:absolute;top:5px;right:5px;width:9px;height:9px;border-radius:50%;background:var(--sg-sand);border:2px solid var(--sg-page);box-shadow:0 1px 3px rgba(0,0,0,.18);pointer-events:none;z-index:4}
      @keyframes sg-orb-breathe{0%,100%{box-shadow:inset 0 2px 8px rgba(176,208,255,.35),0 0 0 3px rgba(54,89,212,.14)}50%{box-shadow:inset 0 2px 10px rgba(196,220,255,.52),0 0 0 7px rgba(54,89,212,.22)}}
      .sg-orb-tooltip{position:absolute;bottom:calc(100% + 10px);left:50%;transform:translateX(-50%) translateY(6px);width:268px;padding:11px 13px;border-radius:12px;background:#1a211e;color:#f3f6f4;border:1px solid rgba(255,255,255,.12);box-shadow:0 14px 32px rgba(10,16,13,.28);opacity:0;visibility:hidden;pointer-events:none;z-index:45;transition:opacity .18s ease,transform .22s cubic-bezier(.22,1,.36,1),visibility .18s ease;text-align:left}
      .sg-orb-tooltip:after{content:"";position:absolute;left:50%;bottom:-6px;width:11px;height:11px;background:#1a211e;border-right:1px solid rgba(255,255,255,.12);border-bottom:1px solid rgba(255,255,255,.12);transform:translateX(-50%) rotate(45deg)}
      .sg-orb-wrap:hover .sg-orb-tooltip,.sg-orb-wrap:focus-within .sg-orb-tooltip,.sg-orb-wrap.is-tip-pinned .sg-orb-tooltip{opacity:1;visibility:visible;pointer-events:auto;transform:translateX(-50%) translateY(0)}
      .sg-orb-tip-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,.10);font-size:12px;font-weight:700}
      .sg-orb-tip-pill{padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;background:rgba(122,149,232,.22);color:#c5d5ff}
      .sg-orb-tip-pill.is-ready{background:rgba(72,187,120,.22);color:#9ae6b4}
      .sg-orb-tip-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:2.5px 0;font-size:11.5px}
      .sg-orb-tip-label{color:#a8b4ae}
      .sg-orb-tip-val{font-weight:600;color:#ffffff;text-align:right}
      .sg-orb-tip-val.is-ready{color:#86efac}
      .sg-orb-tip-foot{margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.08);font-size:11px;line-height:1.45;color:#b8c4be}
      .sg-orb-tip-link{display:inline-flex;align-items:center;gap:3px;margin-top:5px;padding:0;border:0;background:transparent;color:#f3d28a;font-size:11px;font-weight:600;cursor:pointer}
      .sg-orb-tip-link:hover{text-decoration:underline;text-underline-offset:2px}
      .sg-orb-controls{display:flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap}
      .sg-dial-capsule{display:inline-flex;align-items:center;gap:6px;padding:2.5px 3px 2.5px 10px;border-radius:999px;background:var(--sg-page);border:1px solid color-mix(in srgb,var(--sg-text) 14%,var(--sg-page));box-shadow:0 2px 6px color-mix(in srgb,var(--sg-text) 5%,transparent)}
      .sg-dial-readout{font-size:11px;font-weight:700;color:var(--sg-ink);white-space:nowrap}
      .sg-dial-readout.is-ready{color:var(--sg-book-moss-deep)}
      .sg-orb-wake-btn{width:22px;height:22px;border-radius:50%;border:0;background:var(--sg-book-moss);color:var(--sg-page);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:transform .18s cubic-bezier(.22,1.3,.36,1),background .15s ease}
      .sg-orb-wake-btn:hover:not(:disabled){background:var(--sg-book-moss-deep);transform:scale(1.08)}
      .sg-orb-wake-btn:active:not(:disabled){transform:scale(.9)}
      .sg-orb-wake-btn:disabled{opacity:.5;cursor:default}
      .sg-orb-ctrl-btn{padding:3px 8px;border-radius:999px;border:1px solid var(--sg-border);background:var(--sg-page);color:var(--sg-text);font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}
      .sg-orb-ctrl-btn:hover:not(:disabled){border-color:var(--sg-book-moss);color:var(--sg-book-moss-deep)}
      .sg-orb-ctrl-btn.is-danger{color:var(--sg-danger)}
      .sg-orb-ctrl-btn.is-danger:hover:not(:disabled){border-color:var(--sg-danger);color:var(--sg-danger)}
      .sg-orb-live-bar{margin-top:10px;padding:10px 14px;border-radius:11px;border:1px solid color-mix(in srgb,var(--sg-book-moss) 28%,var(--sg-border));background:var(--sg-book-moss-soft);display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--sg-text);overflow-wrap:anywhere}
      /* 4) Fine Curved Moss Optical Fiber Rising Into Open Book */
      .sg-pipe-chute{position:relative;height:100px;min-width:0}
      .sg-pipe-chute-svg{position:absolute;left:-10px;top:-28px;width:calc(100% + 14px);height:136px;overflow:visible;pointer-events:none;z-index:8}
      @keyframes sg-conduit-pulse{0%{opacity:.25;transform:translateX(-28px)}50%{opacity:1}100%{opacity:.25;transform:translateX(20px)}}
      .sg-pipe-wrap.is-running .sg-conduit-bead{animation:sg-conduit-pulse 1.4s cubic-bezier(.4,0,.2,1) infinite}
      @media (prefers-reduced-motion:reduce){
        .sg-md-cite-bubble,.sg-md-open-body.is-slide-next,.sg-md-open-body.is-slide-prev,.sg-pipe-wrap.is-running .sg-orb-core,.sg-pipe-wrap.is-running .sg-conduit-bead{animation:none!important}
      }
      @container sg-topic-directory (max-width: 900px){
        .sg-md-spread{grid-template-columns:1fr;min-height:360px}
        .sg-md-spread:after{display:none}
        .sg-md-leaf.is-left,.sg-md-leaf.is-right{padding:18px 20px 14px}
        .sg-md-leaf-hdr.is-spacer{display:none}
        .sg-pipe-stage{grid-template-columns:1fr;gap:14px;padding:16px}
        .sg-pipe-belt,.sg-pipe-chute{display:none}
      }
      @media (max-width: 900px){
        .sg-md-spread{grid-template-columns:1fr;min-height:360px}
        .sg-md-spread:after{display:none}
        .sg-md-leaf.is-left,.sg-md-leaf.is-right{padding:18px 20px 14px}
        .sg-md-leaf-hdr.is-spacer{display:none}
        .sg-pipe-stage{grid-template-columns:1fr;gap:14px;padding:16px}
        .sg-pipe-belt,.sg-pipe-chute{display:none}
      }
    `

    function formatCompactTokens(value) {
      const n = Math.max(0, Math.round(Number(value || 0)))
      if (n < 1000) return String(n)
      return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
    }

    function formatCountdownMs(ms) {
      const value = Number(ms || 0)
      if (!Number.isFinite(value) || value <= 0) return '已满足'
      const totalMinutes = Math.ceil(value / 60_000)
      if (totalMinutes < 1) return '< 1 分钟'
      const hours = Math.floor(totalMinutes / 60)
      const minutes = totalMinutes % 60
      if (hours > 0) return '还剩 ' + hours + ' 小时' + (minutes ? ' ' + minutes + ' 分' : '')
      return '还剩 ' + minutes + ' 分钟'
    }

    function formatCompactCountdownMs(ms) {
      const value = Number(ms || 0)
      if (!Number.isFinite(value) || value <= 0) return '已就绪'
      const totalMinutes = Math.ceil(value / 60_000)
      if (totalMinutes < 1) return '<1m'
      const hours = Math.floor(totalMinutes / 60)
      const minutes = totalMinutes % 60
      if (hours > 0) return hours + 'h' + (minutes ? ' ' + minutes + 'm' : '')
      return minutes + 'm'
    }

    function formatSlipDate(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return eventDayKey(iso) || ''
      const now = new Date()
      const pad = (v) => String(v).padStart(2, '0')
      const timeStr = pad(date.getHours()) + ':' + pad(date.getMinutes())
      const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
      if (sameDay(date, now)) return '今天 ' + timeStr
      const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      if (sameDay(date, yesterday)) return '昨天 ' + timeStr
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    function splitChaptersForSpread(chapters) {
      const list = Array.isArray(chapters) ? chapters.map((chapter, chIdx) => ({ chapter, chIdx })) : []
      if (list.length <= 1) return { left: list, right: [] }
      const weights = list.map((item) => 1.5 + ((item.chapter?.sections || []).length || 1))
      const totalWeight = weights.reduce((acc, w) => acc + w, 0)
      let bestSplit = 1
      let bestDiff = Infinity
      let running = 0
      for (let i = 0; i < list.length - 1; i++) {
        running += weights[i]
        const diff = Math.abs(running - (totalWeight - running))
        if (diff < bestDiff) {
          bestDiff = diff
          bestSplit = i + 1
        }
      }
      return { left: list.slice(0, bestSplit), right: list.slice(bestSplit) }
    }

    function createSpringValue(initial = 0, stiffness = 260, damping = 30) {
      return {
        x: initial,
        v: 0,
        target: initial,
        stiffness,
        damping,
        step(dt) {
          const sub = 4
          const h = dt / sub
          for (let i = 0; i < sub; i++) {
            const a = -this.stiffness * (this.x - this.target) - this.damping * this.v
            this.v += a * h
            this.x += this.v * h
          }
        },
        settled() {
          return Math.abs(this.x - this.target) < 0.004 && Math.abs(this.v) < 0.02
        },
      }
    }

    function canRunFluidSpring() {
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function' || typeof window.cancelAnimationFrame !== 'function') return false
      if (typeof Element === 'undefined') return false
      try {
        if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false
      } catch {}
      return true
    }

    function hasDirectoryMdModel(directory) {
      return Boolean(directory?.directoryMd && (directory.directoryMd.exists || (directory.directoryMd.chapters?.length || 0) > 0 || directory.warehouse || directory.dreamingSchedule))
    }

    function formatBackupReason(reason) {
      if (reason === 'dreaming') return 'Dreaming 修改前'
      if (reason === 'before-revert') return '上次撤销前'
      if (reason === 'init') return '初始化前'
      return '手动修改前'
    }

    function formatBackupTime(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso).slice(0, 19)
      const pad = (v) => String(v).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    }

    function selectDistinctBackups(backups, currentVersion) {
      const list = Array.isArray(backups) ? backups : []
      const seenVersions = new Map()
      for (const item of list) {
        if (!item || !item.id) continue
        const key = item.version || item.id
        const prev = seenVersions.get(key)
        if (!prev) {
          seenVersions.set(key, item)
        } else if (prev.reason === 'before-revert' && item.reason !== 'before-revert') {
          seenVersions.set(key, item)
        }
      }
      return [...seenVersions.values()]
        .map((item) => ({
          ...item,
          isCurrent: Boolean(currentVersion && item.version && item.version === currentVersion),
        }))
        .sort((left, right) => {
          if (left.isCurrent !== right.isCurrent) return left.isCurrent ? 1 : -1
          return String(right.createdAt || '').localeCompare(String(left.createdAt || ''))
        })
    }

    function MdHeaderTools({ directoryMd, namespace, onDirectoryChanged, onFeedback }) {
      const [fileBusy, setFileBusy] = React.useState('')
      const [revertOpen, setRevertOpen] = React.useState(false)
      const [selectedSnapId, setSelectedSnapId] = React.useState('')
      const [revertError, setRevertError] = React.useState('')
      const estimatedTokens = Number(directoryMd?.estimatedTokens || 0)
      const targetBudget = Number(directoryMd?.targetBudget || 2000)
      const overBudget = Boolean(directoryMd?.overBudget)
      const currentChars = Number(directoryMd?.charCount ?? (typeof directoryMd?.raw === 'string' ? directoryMd.raw.length : 0))
      const fillPct = Math.min(100, Math.max(6, Math.round((estimatedTokens / Math.max(1, targetBudget)) * 100)))
      const exactBudgetLabel = '地图体积 ' + estimatedTokens.toLocaleString('zh-CN') + ' / ' + targetBudget.toLocaleString('zh-CN') + ' tokens'
      const budgetTitle = overBudget
        ? (exactBudgetLabel + ' · 略超建议体积，下次 Dreaming 会自动合并精简零碎过程（不会拒收）')
        : (exactBudgetLabel + ' · 长期记忆地图软体积预算')

      const distinctBackups = React.useMemo(
        () => selectDistinctBackups(directoryMd?.backups, directoryMd?.version),
        [directoryMd?.backups, directoryMd?.version],
      )
      const restorableBackups = React.useMemo(
        () => distinctBackups.filter((item) => !item.isCurrent),
        [distinctBackups],
      )

      React.useEffect(() => {
        if (!revertOpen || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !fileBusy) setRevertOpen(false)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [revertOpen, fileBusy])

      const handleOpenFile = async () => {
        if (fileBusy) return
        setFileBusy('open')
        onFeedback?.({ kind: '', text: '' })
        try {
          await api('topics/open-file', { namespace }, { method: 'POST' })
          onFeedback?.({ kind: 'ok', text: '已打开本地 directory.md，保存后这里会自动刷新。' })
        } catch (reason) {
          onFeedback?.({ kind: 'error', text: reason?.message || '暂时无法打开 directory.md。' })
        } finally {
          setFileBusy('')
        }
      }

      const openRevertConfirm = () => {
        if (fileBusy) return
        setRevertError('')
        const preferred = restorableBackups.find((item) => item.reason !== 'before-revert')
          || restorableBackups[0]
          || distinctBackups[0]
          || null
        setSelectedSnapId(preferred?.id || '')
        setRevertOpen(true)
      }

      const handleConfirmRevert = async () => {
        if (fileBusy) return
        const targetSnap = distinctBackups.find((item) => item.id === selectedSnapId) || restorableBackups[0] || null
        if (distinctBackups.length > 0 && !targetSnap) return
        setFileBusy('revert')
        setRevertError('')
        onFeedback?.({ kind: '', text: '' })
        try {
          const payload = targetSnap?.id ? { snapshotId: targetSnap.id } : {}
          await api('topics/revert-md', { namespace }, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
          setRevertOpen(false)
          const timeText = targetSnap?.createdAt ? ('（' + formatBackupTime(targetSnap.createdAt) + '）') : ''
          onFeedback?.({ kind: 'ok', text: '已恢复至选定的 directory.md 历史快照' + timeText + '。' })
          await onDirectoryChanged?.()
        } catch (reason) {
          const msg = reason?.message || '撤销失败，请重试。'
          setRevertError(msg)
          onFeedback?.({ kind: 'error', text: msg })
        } finally {
          setFileBusy('')
        }
      }

      const selectedSnap = distinctBackups.find((item) => item.id === selectedSnapId) || null
      const canConfirmRevert = !fileBusy && (distinctBackups.length === 0 || (Boolean(selectedSnap) && !selectedSnap.isCurrent))

      return h('div', { className: 'sg-md-head-tools', 'data-testid': 'md-head-tools' },
        h('span', {
          className: 'sg-md-gauge-pill' + (overBudget ? ' is-over' : ''),
          'data-testid': 'md-token-meter',
          title: budgetTitle,
          'aria-label': exactBudgetLabel,
        },
        h('span', { className: 'sg-md-gauge-bar', 'aria-hidden': 'true' },
          h('span', { className: 'sg-md-gauge-fill', style: { width: fillPct + '%' } })),
        h('span', null, formatCompactTokens(estimatedTokens) + ' / ' + formatCompactTokens(targetBudget))),
        directoryMd?.hasBackup ? h('button', {
          type: 'button',
          className: 'sg-md-head-btn',
          'data-testid': 'revert-directory-md-btn',
          disabled: Boolean(fileBusy),
          onClick: openRevertConfirm,
        }, fileBusy === 'revert' ? '恢复中…' : '撤销上次修改') : null,
        h('button', {
          type: 'button',
          className: 'sg-md-head-btn',
          'data-testid': 'open-directory-md-btn',
          disabled: Boolean(fileBusy),
          onClick: handleOpenFile,
          title: '在本地打开 directory.md',
        },
        h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
          h('path', { d: 'M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z', stroke: 'currentColor', strokeWidth: 1.35, strokeLinejoin: 'round' }),
          h('path', { d: 'M9 2.5v3.5h3.5', stroke: 'currentColor', strokeWidth: 1.35, strokeLinejoin: 'round' })),
        fileBusy === 'open' ? '打开中…' : 'directory.md'),
        revertOpen ? h('div', {
          className: 'sg-md-modal-backdrop',
          role: 'presentation',
          onClick: (event) => { if (event.target === event.currentTarget && !fileBusy) setRevertOpen(false) },
        },
        h('section', {
          className: 'sg-md-modal-card',
          'data-testid': 'md-revert-dialog',
          role: 'alertdialog',
          'aria-modal': 'true',
          'aria-labelledby': 'sg-md-revert-title',
        },
        h('div', { className: 'sg-md-modal-head' },
          h('h3', { id: 'sg-md-revert-title', className: 'sg-md-modal-title' }, '确认恢复 directory.md 历史快照？'),
          h('button', {
            type: 'button',
            className: 'sg-md-modal-close',
            'aria-label': '关闭窗口',
            disabled: Boolean(fileBusy),
            onClick: () => setRevertOpen(false),
          }, '×')),
        h('p', { className: 'sg-md-modal-desc' },
          '当前目录约 ' + formatCompactTokens(estimatedTokens) + ' tokens' + (currentChars > 0 ? ('（' + formatCompactTokens(currentChars) + ' 字）') : '') + '。请选择要恢复的历史版本，恢复前会自动备份当前内容，不会丢失数据。'),
        distinctBackups.length > 0
          ? h('div', { className: 'sg-md-snap-list', role: 'radiogroup', 'aria-label': '历史快照列表' },
            distinctBackups.map((snap) => {
              const isSelected = snap.id === selectedSnapId
              return h('button', {
                key: snap.id,
                type: 'button',
                role: 'radio',
                'aria-checked': isSelected,
                className: 'sg-md-snap-item' + (isSelected ? ' is-selected' : ''),
                'data-testid': 'md-revert-snap-option',
                'data-snapshot-id': snap.id,
                disabled: snap.isCurrent || Boolean(fileBusy),
                onClick: () => setSelectedSnapId(snap.id),
              },
              h('span', { className: 'sg-md-snap-radio', 'aria-hidden': 'true' }),
              h('span', { className: 'sg-md-snap-body' },
                h('span', { className: 'sg-md-snap-label' },
                  formatBackupReason(snap.reason),
                  snap.isCurrent ? h('span', { className: 'sg-md-snap-same' }, '与当前相同') : null),
                h('span', { className: 'sg-md-snap-time' }, formatBackupTime(snap.createdAt))),
              snap.size > 0 ? h('span', { className: 'sg-md-snap-size' }, formatCompactTokens(snap.size) + ' 字') : null)
            }))
          : h('p', { className: 'sg-md-modal-desc' }, '将恢复至上一份可用快照。'),
        revertError ? h('p', { className: 'sg-md-modal-err', role: 'alert' }, revertError) : null,
        h('div', { className: 'sg-md-modal-acts' },
          h('button', {
            type: 'button',
            className: 'sg-md-modal-cancel',
            'data-testid': 'md-revert-cancel-btn',
            disabled: Boolean(fileBusy),
            onClick: () => setRevertOpen(false),
          }, '取消'),
          h('button', {
            type: 'button',
            className: 'sg-md-modal-confirm',
            'data-testid': 'md-revert-confirm-btn',
            disabled: !canConfirmRevert,
            onClick: handleConfirmRevert,
          }, fileBusy === 'revert' ? '正在恢复…' : '确认恢复快照')))) : null)
    }

    function renderMdCitedInline(displayText, citations, activeCitationId, onSelectCitation) {
      const byId = new Map((citations || []).map((item) => [item.eventId, item]))
      const source = String(displayText || '')
      const parts = []
      const regex = /\[\[cite:(\d+):([^\]]+)\]\]/g
      let lastIndex = 0
      let match
      let key = 0
      while ((match = regex.exec(source)) !== null) {
        if (match.index > lastIndex) {
          parts.push(...renderTopicInline(source.slice(lastIndex, match.index)).map((node, idx) =>
            typeof node === 'string' ? node : React.cloneElement(node, { key: 't-' + key++ + '-' + idx })))
        }
        const citeIndex = match[1]
        const eventId = match[2]
        const citation = byId.get(eventId)
        const isOpen = activeCitationId === eventId
        parts.push(h('button', {
          key: 'cite-' + key++,
          type: 'button',
          className: 'sg-md-cite-badge' + (isOpen ? ' is-open' : ''),
          'data-testid': 'md-cite-badge',
          'data-event-id': eventId,
          'aria-expanded': isOpen,
          title: citation ? ('[' + citeIndex + '] ' + citation.title) : ('查看事件 ' + eventId),
          onClick: () => onSelectCitation(citation || { index: Number(citeIndex), eventId, title: '记忆事件', summary: '', createdAt: '' }),
        }, citeIndex))
        lastIndex = regex.lastIndex
      }
      if (lastIndex < source.length) {
        parts.push(...renderTopicInline(source.slice(lastIndex)).map((node, idx) =>
          typeof node === 'string' ? node : React.cloneElement(node, { key: 'e-' + key++ + '-' + idx })))
      }
      return parts
    }

    function MdCitationBubble({ citation, openEvent, onClose }) {
      if (!citation) return null
      const shortRef = citation.rawRef || (citation.eventId ? citation.eventId.slice(0, 12) : '')
      const day = citation.createdAt ? String(citation.createdAt).slice(0, 10) : ''
      return h('aside', { className: 'sg-md-cite-bubble', 'data-testid': 'md-citation-popover', 'aria-label': '引用原事件详情' },
        h('div', { className: 'sg-md-cite-card-head' },
          h('span', { className: 'sg-md-cite-card-tag' }, '[' + citation.index + ']'),
          shortRef ? h('span', { className: 'sg-md-cite-card-id' }, shortRef) : null,
          day ? h('span', { className: 'sg-md-cite-card-date' }, day) : null,
          h('button', { type: 'button', className: 'sg-md-cite-card-close', 'aria-label': '关闭引用详情', onClick: onClose }, '×')),
        h('h4', { className: 'sg-md-cite-card-title' }, citation.title || '记忆事件'),
        citation.summary ? h('p', { className: 'sg-md-cite-card-sum' }, citation.summary) : null,
        h('div', { className: 'sg-md-cite-card-foot' },
          h('button', {
            type: 'button',
            className: 'sg-md-cite-open-btn',
            onClick: (event) => openEvent?.({ id: citation.eventId, title: citation.title }, event.currentTarget),
          }, '查看完整事件与原始对话 ↗')))
    }

    function renderMdSectionBlocks(blocks, citations, activeCitation, onSelectCitation, openEvent, onCloseCitation) {
      const nodes = []
      let listItems = []
      const flushList = () => {
        if (!listItems.length) return
        nodes.push(h('ul', { key: 'ul-' + nodes.length }, listItems))
        listItems = []
      }
      ;(blocks || []).forEach((block, index) => {
        const blockKey = 'blk-' + index
        const isActiveBlock = activeCitation && activeCitation.blockKey === blockKey
        const activeIdForBlock = isActiveBlock ? activeCitation.citation.eventId : ''
        const inline = renderMdCitedInline(
          block.displayText || block.rawText,
          citations,
          activeIdForBlock,
          (citation) => onSelectCitation(blockKey, citation),
        )
        const bubble = isActiveBlock
          ? h(MdCitationBubble, { key: 'pop-' + index, citation: activeCitation.citation, openEvent, onClose: onCloseCitation })
          : null
        if (block.kind === 'list-item') {
          listItems.push(h('li', { key: 'li-' + index }, inline, bubble))
          return
        }
        flushList()
        if (block.kind === 'heading') {
          nodes.push(h('div', { key: 'hw-' + index, className: 'sg-md-block-wrap' }, h('h4', null, inline), bubble))
        } else if (block.kind === 'quote') {
          nodes.push(h('div', { key: 'qw-' + index, className: 'sg-md-block-wrap' }, h('blockquote', null, inline), bubble))
        } else {
          nodes.push(h('div', { key: 'pw-' + index, className: 'sg-md-block-wrap' }, h('p', null, inline), bubble))
        }
      })
      flushList()
      return nodes
    }

    const CRATE_SLIP_RULES = ['var(--sg-book-moss)', 'var(--sg-sand)', 'var(--sg-water)']

    function IllustratedPipeline({ warehouse, namespace, revision, initialRun, initialSchedule, active, openEvent, onDirectoryChanged, onOpenDreamingSession, onOpenDreamingPage }) {
      const [crateExpanded, setCrateExpanded] = React.useState(false)
      const [tipPinned, setTipPinned] = React.useState(false)
      const [run, setRun] = React.useState(initialRun || null)
      const [schedule, setSchedule] = React.useState(initialSchedule || null)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [nowTick, setNowTick] = React.useState(() => Date.now())
      const [fetchedAt, setFetchedAt] = React.useState(() => Date.now())

      React.useEffect(() => {
        if (initialRun !== undefined) setRun(initialRun || null)
      }, [initialRun])
      React.useEffect(() => {
        if (initialSchedule !== undefined) {
          setSchedule(initialSchedule || null)
          setFetchedAt(Date.now())
        }
      }, [initialSchedule])
      const running = run?.status === 'running'
      const pausing = run?.status === 'pausing'
      const paused = run?.status === 'paused'
      const outstanding = running || pausing || paused

      const hasCountdown = Boolean(
        !outstanding
        && schedule
        && schedule.autoEnabled
        && schedule.workspaceAutoEnabled
        && !schedule.budgetExceeded
        && schedule.statusCode !== 'below_threshold'
        && (Number(schedule.cooldownRemainingMs || 0) > 0
          || (!schedule.hasActiveSession && Number(schedule.idleRemainingMs || 0) > 0)),
      )
      React.useEffect(() => {
        if (!active || !hasCountdown || typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined
        const timer = window.setInterval(() => setNowTick(Date.now()), 30_000)
        return () => window.clearInterval?.(timer)
      }, [active, hasCountdown])

      React.useEffect(() => {
        if (!active || !namespace || busy) return undefined
        // Idle state reuses MemoryPage's 30s dashboard poll instead of issuing a
        // duplicate background request. Only poll directly while Dreaming is active
        // (2.5s progress updates) or once if standalone caller omitted initialSchedule.
        const needFastPoll = running || pausing
        const needInitialFetch = !initialSchedule && !schedule
        if (!needFastPoll && !needInitialFetch) return undefined
        const controller = new AbortController()
        let timer
        const poll = () => api('dreaming', { namespace }, { signal: controller.signal }).then((value) => {
          if (controller.signal.aborted) return
          const prevStatus = run?.status
          const nextRun = value?.run || null
          setRun(nextRun)
          if (value?.schedule) {
            setSchedule(value.schedule)
            setFetchedAt(Date.now())
          }
          if (prevStatus && nextRun?.status && prevStatus !== nextRun.status && ['completed', 'paused', 'terminated'].includes(nextRun.status)) {
            void onDirectoryChanged?.()
          }
          setError('')
        }).catch(() => {}).finally(() => {
          if (!controller.signal.aborted && needFastPoll) timer = window.setTimeout(poll, 2500)
        })
        timer = window.setTimeout(poll, needFastPoll ? 2500 : 0)
        return () => { controller.abort(); window.clearTimeout(timer) }
      }, [active, namespace, busy, running, pausing, run?.status, initialSchedule, schedule, onDirectoryChanged])

      const control = async (action) => {
        if (busy) return
        setBusy(action); setError('')
        try {
          const params = { namespace, action }
          if (action !== 'start' && run?.id) params.id = run.id
          const updated = await api('dreaming', params, { method: 'POST' })
          setRun(updated?.run || null)
          if (updated?.schedule) {
            setSchedule(updated.schedule)
            setFetchedAt(Date.now())
          }
          if (action === 'terminate') void onDirectoryChanged?.()
        } catch (reason) {
          setError(reason?.message || '操作失败，请重试。')
        } finally {
          setBusy('')
        }
      }

      const openSession = async () => {
        if (busy || !run?.id) return
        setBusy('open'); setError('')
        try {
          const response = await api('dreaming', { namespace, action: 'open-session', id: run.id }, { method: 'POST' })
          if (response.available === false) { setError(response.reason || '当前无法打开会话。'); return }
          if (response.sessionId && onOpenDreamingSession) await onOpenDreamingSession(response.sessionId, Boolean(response.archived))
        } catch (reason) {
          setError(reason?.message || '无法打开 Dreaming 会话。')
        } finally {
          setBusy('')
        }
      }

      const total = Number(warehouse?.total || 0)
      const preview = Array.isArray(warehouse?.preview) ? warehouse.preview.slice(0, 3) : []
      const hasFlowItems = total > 0 || running
      const elapsed = Math.max(0, nowTick - fetchedAt)
      const cooldownTotal = Math.max(1, Number(schedule?.cooldownMs || 86_400_000))
      const cooldownRem = schedule ? Math.max(0, Number(schedule.cooldownRemainingMs || 0) - elapsed) : 0
      const idleTotal = Math.max(1, Number(schedule?.idleThresholdMs || 1_800_000))
      const idleRem = schedule
        ? (schedule.hasActiveSession ? idleTotal : Math.max(0, Number(schedule.idleRemainingMs || 0) - elapsed))
        : 0
      const warehouseCount = Number(schedule?.warehouseCount ?? total)
      const autoMinEvents = Math.max(1, Number(schedule?.autoMinEvents || 5))
      const belowThreshold = Boolean(schedule && schedule.statusCode === 'below_threshold')

      const cooldownText = !schedule ? '读取中…'
        : !schedule.autoEnabled ? '全局自动已关闭'
        : !schedule.workspaceAutoEnabled ? '本工作区已关闭'
        : schedule.budgetExceeded ? '今日额度已满'
        : cooldownRem > 0 ? formatCountdownMs(cooldownRem) : '已过冷却期'
      const idleText = !schedule ? '读取中…'
        : schedule.hasActiveSession ? '等待当前对话空闲'
        : idleRem > 0 ? formatCountdownMs(idleRem) : '已满足空闲'
      const lastStoppedError = !outstanding && run?.status === 'terminated' && run?.pauseReason === 'error'
      const needsAttention = !outstanding && Boolean(schedule?.needsAttention)
      const budgetAdvisory = schedule?.budgetAdvisory || null
      const budgetNeedsAction = !outstanding && Boolean(budgetAdvisory?.shouldSuggestIncrease)
      const showAttentionDot = needsAttention || budgetNeedsAction
      const lastStoppedBudget = !outstanding && ((run?.status === 'terminated' && run?.pauseReason === 'budget') || Boolean(schedule?.budgetExceeded))
      const failureInfo = lastStoppedError ? describeDreamingFailure(run?.reason, schedule?.lastFailureCategory) : null
      const tooltipSummary = lastStoppedError ? ((failureInfo?.title || '上次整理未完成') + '：' + (failureInfo?.guidance || run?.reason || '请查看排查记录。'))
        : budgetNeedsAction ? ('近 ' + (budgetAdvisory.windowDays || 7) + ' 天已有 ' + budgetAdvisory.recentExhaustedDays + ' 天用满每日额度，建议适当调高上限。')
        : lastStoppedBudget ? '今日额度已用完，已保存进度，明日零点自动继续。'
        : (schedule?.statusText || ('满 24h 冷却 + 无活跃会话且空闲满 30 分钟 + 攒满 ' + autoMinEvents + ' 条新事件后自动醒来'))

      const autoBlocked = Boolean(schedule && (!schedule.autoEnabled || !schedule.workspaceAutoEnabled || schedule.budgetExceeded))
      const chipText = running ? '整理中'
        : pausing ? '暂停中'
        : paused ? '已暂停'
        : lastStoppedBudget ? '明日续'
        : !schedule ? '待机'
        : !schedule.autoEnabled || !schedule.workspaceAutoEnabled ? '自动关'
        : belowThreshold ? ('攒 ' + warehouseCount + '/' + autoMinEvents)
        : cooldownRem > 0 ? formatCompactCountdownMs(cooldownRem)
        : schedule.hasActiveSession ? '待空闲'
        : idleRem > 0 ? formatCompactCountdownMs(idleRem)
        : warehouseCount > 0 || schedule.hasChanges ? '已就绪'
        : '已整理'

      // Horology bezel progress ring (r = 37 => circumference = 232.5)
      const ringCircumference = 233
      const ringRatio = running ? 1
        : autoBlocked ? 0.12
        : !schedule ? 0.25
        : belowThreshold ? Math.max(0.18, Math.min(0.85, warehouseCount / autoMinEvents))
        : cooldownRem > 0 ? Math.max(0.12, Math.min(0.95, 1 - cooldownRem / cooldownTotal))
        : schedule.hasActiveSession ? 0.72
        : idleRem > 0 ? Math.max(0.2, Math.min(0.96, 1 - idleRem / idleTotal))
        : (warehouseCount > 0 || schedule.hasChanges ? 0.96 : 1)
      const ringDash = Math.round(ringCircumference * ringRatio) + ' ' + ringCircumference
      const ringStroke = running ? 'var(--sg-water)'
        : paused || lastStoppedBudget ? 'var(--sg-sand)'
        : belowThreshold ? 'color-mix(in srgb,var(--sg-sand) 75%,var(--sg-book-moss))'
        : (chipText === '已就绪' || chipText === '已整理') ? 'var(--sg-book-moss)'
        : 'color-mix(in srgb,var(--sg-book-moss) 68%,var(--sg-water))'

      return h('div', {
        className: 'sg-pipe-wrap' + (running ? ' is-running' : paused ? ' is-paused' : ''),
        'data-testid': 'stratagate-illustrated-pipeline',
      },
      h('div', { className: 'sg-pipe-stage' },
        // Station 1: Braun / Muji Recessed Archival Slip Tray
        h('section', {
          className: 'sg-crate-wrap',
          'data-testid': 'stratagate-warehouse-card',
          'aria-label': '未整理仓库',
        },
        h('div', { className: 'sg-crate-box' },
          h('button', {
            type: 'button',
            className: 'sg-crate-tag' + (total > 0 ? ' is-clickable' : ''),
            'aria-expanded': total > 0 ? crateExpanded : undefined,
            'aria-label': total > 0 ? ('档案托盘：' + total + ' 条待整理，点击展开全部') : '档案托盘：已全部整理',
            title: total > 0 ? ('共 ' + total + ' 条待整理事件，点击展开/收起全部列表') : '档案托盘已清空，所有事件都已巡检',
            onClick: () => { if (total > 0) setCrateExpanded((v) => !v) },
          },
          h('span', null, '档案托盘'),
          h('span', { className: 'sg-crate-tag-sep', 'aria-hidden': 'true' }, '·'),
          h('span', {
            className: 'sg-crate-pin' + (total === 0 ? ' is-empty' : ''),
            'data-testid': 'warehouse-count-pin',
          }, total > 0 ? String(total) : '✓'),
          h('span', { className: 'sg-crate-pin' + (total === 0 ? ' is-empty' : '') }, total > 0 ? '待整理' : '已清')),
          total > 0 ? h('button', {
            type: 'button',
            className: 'sg-crate-more-btn',
            'aria-expanded': crateExpanded,
            onClick: () => setCrateExpanded((v) => !v),
          }, crateExpanded ? '收起列表' : ('展开全部 ' + total + ' 条 ›')) : null,
          total > 0 && preview.length > 0
            ? h('div', { className: 'sg-crate-cards' + (preview.length < 3 ? ' is-few' : '') },
              preview.map((item, idx) => h('button', {
                key: item.id,
                type: 'button',
                className: 'sg-crate-note nc' + (idx + 1),
                'data-testid': 'warehouse-slip',
                title: item.title || '未命名事件',
                onClick: (click) => openEvent?.(item, click.currentTarget),
              },
              h('div', { className: 'sg-crate-note-meta' },
                h('span', null, formatSlipDate(item.createdAt) || eventDayKey(item.createdAt) || '近期'),
                h('span', { className: 'sg-crate-note-rule', style: { background: CRATE_SLIP_RULES[idx % CRATE_SLIP_RULES.length] }, 'aria-hidden': 'true' })),
              h('div', { className: 'sg-crate-note-txt' }, item.title || '未命名事件'))))
            : total > 0
              ? h('button', {
                type: 'button',
                className: 'sg-crate-empty-seal',
                style: { cursor: 'pointer' },
                onClick: () => setCrateExpanded((v) => !v),
              },
              h('div', { className: 'sg-crate-empty-copy' },
                h('strong', null, total + ' 条待整理事件'),
                h('span', null, '点击展开完整列表')))
              : h('div', { className: 'sg-crate-empty-seal', 'data-testid': 'warehouse-empty-seal' },
                h('div', { className: 'sg-crate-wax-seal', 'aria-hidden': 'true' },
                  h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', focusable: 'false' },
                    h('path', { d: 'M3.6 8.3L6.5 11.2L12.4 5.2', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }))),
                h('div', { className: 'sg-crate-empty-copy' },
                  h('strong', null, '全部长期记忆已整理入册'),
                  h('span', null, '静待新事件落入档案托盘'))))),

        // Station 2: Precision Architectural Flow Conduit
        h('div', { className: 'sg-pipe-belt', 'aria-hidden': 'true' },
          h('svg', { viewBox: '0 0 96 56', fill: 'none', focusable: 'false' },
            h('defs', null,
              h('linearGradient', { id: 'sg-desk-conduit-grad', x1: 10, y1: 28, x2: 82, y2: 28, gradientUnits: 'userSpaceOnUse' },
                h('stop', { stopColor: 'var(--sg-sand)', stopOpacity: 0.2 }),
                h('stop', { offset: 1, stopColor: 'var(--sg-book-moss-deep)' }))),
            h('line', { x1: 0, y1: 28, x2: 86, y2: 28, stroke: 'color-mix(in srgb,var(--sg-text) 16%,var(--sg-page))', strokeWidth: 1.5 }),
            hasFlowItems
              ? h(React.Fragment, null,
                h('line', { x1: 10, y1: 28, x2: 82, y2: 28, stroke: 'url(#sg-desk-conduit-grad)', strokeWidth: 2.2, strokeLinecap: 'round' }),
                h('circle', { cx: 62, cy: 28, r: 3.5, fill: 'var(--sg-book-moss-deep)', className: 'sg-conduit-bead' }),
                h('path', { d: 'M82 24L88 28L82 32', stroke: 'var(--sg-book-moss-deep)', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }))
              : h(React.Fragment, null,
                h('circle', { cx: 8, cy: 28, r: 2.4, fill: 'color-mix(in srgb,var(--sg-text) 24%,var(--sg-page))' }),
                h('line', { x1: 24, y1: 24, x2: 24, y2: 32, stroke: 'color-mix(in srgb,var(--sg-text) 16%,var(--sg-page))', strokeWidth: 1 }),
                h('line', { x1: 48, y1: 24, x2: 48, y2: 32, stroke: 'color-mix(in srgb,var(--sg-text) 16%,var(--sg-page))', strokeWidth: 1 }),
                h('line', { x1: 72, y1: 24, x2: 72, y2: 32, stroke: 'color-mix(in srgb,var(--sg-text) 16%,var(--sg-page))', strokeWidth: 1 }),
                h('path', { d: 'M82 24L88 28L82 32', stroke: 'color-mix(in srgb,var(--sg-text) 42%,var(--sg-page))', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' })))),

        // Station 3: Mechanical Sapphire Moon-Phase Watch Dial + Sleek Dark Hover Tooltip
        h('section', {
          className: 'sg-orb-wrap' + (tipPinned ? ' is-tip-pinned' : ''),
          'data-testid': 'stratagate-dreaming-deck',
          'aria-label': 'Dreaming 整理器',
        },
        h('div', {
          className: 'sg-orb-tooltip',
          'data-testid': 'dreaming-schedule-tooltip',
          role: 'tooltip',
        },
        h('div', { className: 'sg-orb-tip-head' },
          h('span', null, 'Dreaming 自动整理'),
          h('span', { className: 'sg-orb-tip-pill' + ((chipText === '已就绪' || running) ? ' is-ready' : '') },
            running ? '整理中' : pausing ? '暂停中' : paused ? '已暂停' : chipText === '已就绪' ? '已就绪' : belowThreshold ? '攒事件中' : '打盹中')),
        h('div', { className: 'sg-orb-tip-row' },
          h('span', { className: 'sg-orb-tip-label' }, '24h 自动冷却'),
          h('span', { className: 'sg-orb-tip-val' + (cooldownText === '已过冷却期' ? ' is-ready' : '') }, cooldownText)),
        h('div', { className: 'sg-orb-tip-row' },
          h('span', { className: 'sg-orb-tip-label' }, '空闲满 30 分钟'),
          h('span', { className: 'sg-orb-tip-val' + (idleText === '已满足空闲' ? ' is-ready' : '') }, idleText)),
        h('div', { className: 'sg-orb-tip-row' },
          h('span', { className: 'sg-orb-tip-label' }, '仓库待整理'),
          h('span', { className: 'sg-orb-tip-val' + (schedule?.meetsAutoThreshold ? ' is-ready' : '') },
            warehouseCount > 0 ? (warehouseCount + ' / ' + autoMinEvents + ' 条新事件') : '暂无新事件')),
        h('div', { className: 'sg-orb-tip-foot' },
          h('div', null, outstanding && run?.activity ? run.activity : tooltipSummary),
          (lastStoppedError || needsAttention) && onOpenDreamingPage
            ? h('button', { type: 'button', className: 'sg-orb-tip-link', 'data-testid': 'orb-dreaming-detail-link', onClick: () => onOpenDreamingPage('long') }, '前往处理 →')
            : budgetNeedsAction && onOpenDreamingPage
              ? h('button', { type: 'button', className: 'sg-orb-tip-link', 'data-testid': 'orb-dreaming-budget-link', onClick: () => onOpenDreamingPage('long') }, '前往调高上限 →')
              : null)),
        h('button', {
          type: 'button',
          className: 'sg-orb-ring-box',
          'aria-label': '查看 Dreaming 自动整理条件',
          'aria-expanded': tipPinned,
          onClick: () => setTipPinned((v) => !v),
        },
        showAttentionDot ? h('span', { className: 'sg-orb-attention-dot', 'data-testid': 'orb-dreaming-attention-dot', 'aria-hidden': 'true' }) : null,
        h('svg', { className: 'sg-orb-ring-svg', viewBox: '0 0 84 84', 'aria-hidden': 'true', focusable: 'false' },
          h('circle', { cx: 42, cy: 42, r: 37, fill: 'none', stroke: 'color-mix(in srgb,var(--sg-text) 10%,var(--sg-page))', strokeWidth: 2.5 }),
          h('circle', { cx: 42, cy: 42, r: 37, fill: 'none', stroke: ringStroke, strokeWidth: 2.5, strokeLinecap: 'round', strokeDasharray: ringDash, transform: 'rotate(-90 42 42)' }),
          h('g', { stroke: 'color-mix(in srgb,var(--sg-text) 24%,var(--sg-page))', strokeWidth: 1, strokeLinecap: 'round' },
            h('line', { x1: 42, y1: 2, x2: 42, y2: 5 }),
            h('line', { x1: 42, y1: 79, x2: 42, y2: 82 }),
            h('line', { x1: 2, y1: 42, x2: 5, y2: 42 }),
            h('line', { x1: 79, y1: 42, x2: 82, y2: 42 }))),
        h('div', { className: 'sg-orb-core', 'aria-hidden': 'true' },
          h('svg', { width: 32, height: 32, viewBox: '0 0 32 32', fill: 'none', focusable: 'false' },
            h('defs', null,
              h('linearGradient', { id: 'sg-desk-moon-grad', x1: 8, y1: 6, x2: 24, y2: 24, gradientUnits: 'userSpaceOnUse' },
                h('stop', { stopColor: '#fff4d2' }),
                h('stop', { offset: 1, stopColor: '#d7b97a' }))),
            h('path', { d: 'M18.8 6.4a10 10 0 1 0 7.8 16.3A8.2 8.2 0 0 1 18.8 6.4Z', fill: 'url(#sg-desk-moon-grad)' }),
            running
              ? h(React.Fragment, null,
                h('path', { d: 'M24 7.5l.9 2.1L27 10.5l-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1Z', fill: '#ffffff' }),
                h('circle', { cx: 26, cy: 16.5, r: 1.1, fill: '#9ae6b4' }),
                h('circle', { cx: 10, cy: 10, r: 1, fill: '#dbe6ff', opacity: 0.9 }))
              : h(React.Fragment, null,
                h('circle', { cx: 23.5, cy: 10.5, r: 1.3, fill: chipText === '已就绪' ? '#9ae6b4' : '#dce8ff' }),
                h('circle', { cx: 25.5, cy: 15.5, r: 0.9, fill: '#ffe6ab' }),
                h('circle', { cx: 19, cy: 13.5, r: 0.8, fill: '#ffffff', opacity: 0.75 }))))),
        h('div', { className: 'sg-orb-controls' },
          !outstanding
            ? h('div', { className: 'sg-dial-capsule', title: tooltipSummary },
              h('span', { className: 'sg-dial-readout' + ((chipText === '已就绪' || chipText === '已整理') ? ' is-ready' : '') }, chipText),
              h('button', {
                type: 'button',
                className: 'sg-orb-wake-btn',
                'data-testid': 'dreaming-wake-btn',
                'aria-label': '立刻叫醒整理',
                title: busy === 'start' ? '正在唤醒…' : '立刻叫醒整理',
                disabled: Boolean(busy),
                onClick: () => control('start'),
              },
              h('svg', { width: 9, height: 9, viewBox: '0 0 12 12', fill: 'currentColor', 'aria-hidden': 'true' },
                h('path', { d: 'M3 2v8l7-4-7-4Z' }))))
            : h(React.Fragment, null,
              h('span', { className: 'sg-dial-readout', style: { padding: '0 4px' } }, chipText),
              run?.sessionId && onOpenDreamingSession ? h('button', { type: 'button', className: 'sg-orb-ctrl-btn', disabled: Boolean(busy), onClick: openSession }, '会话 ↗') : null,
              running || pausing ? h('button', { type: 'button', className: 'sg-orb-ctrl-btn', disabled: Boolean(busy) || pausing, onClick: () => control('pause') }, pausing ? '暂停中' : '暂停') : null,
              paused && !run?.replanRequired ? h('button', { type: 'button', className: 'sg-orb-ctrl-btn', disabled: Boolean(busy), onClick: () => control('resume') }, '继续') : null,
              h('button', { type: 'button', className: 'sg-orb-ctrl-btn is-danger', disabled: Boolean(busy), onClick: () => control('terminate') }, '终止')))),

        // Station 4: Fine Curved Olive Optical Fiber Rising Into Open Book
        h('div', { className: 'sg-pipe-chute', 'aria-hidden': 'true' },
          h('svg', { className: 'sg-pipe-chute-svg', viewBox: '0 0 130 136', fill: 'none', focusable: 'false' },
            h('path', { d: 'M 4 78 L 54 78 C 84 78, 92 66, 92 44 L 92 8', stroke: 'var(--sg-book-moss)', strokeWidth: hasFlowItems ? 2.1 : 1.7, strokeLinecap: 'round', opacity: hasFlowItems ? 0.92 : 0.7 }),
            h('path', { d: 'M 86 15 L 92 6 L 98 15', stroke: 'var(--sg-book-moss)', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }),
            hasFlowItems
              ? h('g', { transform: 'translate(76, 32)' },
                h('rect', { width: 32, height: 36, rx: 5, fill: 'var(--sg-page)', stroke: 'var(--sg-book-moss-deep)', strokeWidth: 1.5 }),
                h('rect', { width: 5, height: 36, rx: 2, fill: 'var(--sg-book-moss-deep)' }),
                h('line', { x1: 10, y1: 11, x2: 26, y2: 11, stroke: 'var(--sg-book-moss)', strokeWidth: 1.8, strokeLinecap: 'round' }),
                h('line', { x1: 10, y1: 18, x2: 23, y2: 18, stroke: 'color-mix(in srgb,var(--sg-book-moss) 45%,var(--sg-page))', strokeWidth: 1.8, strokeLinecap: 'round' }),
                h('line', { x1: 10, y1: 25, x2: 20, y2: 25, stroke: 'color-mix(in srgb,var(--sg-book-moss) 25%,var(--sg-page))', strokeWidth: 1.8, strokeLinecap: 'round' }))
              : h(React.Fragment, null,
                h('circle', { cx: 92, cy: 44, r: 4.2, fill: 'var(--sg-page)', stroke: 'var(--sg-book-moss)', strokeWidth: 1.6 }),
                h('circle', { cx: 92, cy: 44, r: 1.7, fill: 'var(--sg-book-moss)' }))))),
      error ? h('p', { className: 'sg-md-action-note error', role: 'alert', style: { marginTop: '10px', marginBottom: 0 } }, error) : null,
      outstanding && (run?.activity || (run?.scope === 'memory' && run?.phase))
        ? h('div', { className: 'sg-orb-live-bar' },
          run?.activity ? h('div', null, run.activity) : null,
          run?.scope === 'memory' && run?.phase ? h(DreamingPhaseBar, { phase: run.phase }) : null)
        : null,
      crateExpanded && total > 0
        ? h('div', { className: 'sg-crate-drawer', 'data-testid': 'warehouse-expanded-drawer' },
          h('div', { className: 'sg-crate-drawer-hdr' },
            h('span', null, '未整理仓库 · 共 ' + total + ' 条待整理事件'),
            h('button', { type: 'button', className: 'sg-crate-drawer-close', onClick: () => setCrateExpanded(false) }, '收起列表')),
          h(TopicEventList, {
            namespace,
            revision,
            topicId: 'pending',
            total,
            active: active && crateExpanded,
            openEvent,
            onDirectoryChanged,
            expandLabel: '查看全部待整理',
            collapseLabel: '收起仓库事件',
          }))
        : null)
    }

    function MdBookshelf({ directory, namespace, active, openEvent, onDirectoryChanged, onSearchInTimeline, onOpenDreamingSession, onOpenDreamingPage, headerControlsInPageHead = false, externalFeedback = null }) {
      const directoryMd = directory.directoryMd || {}
      const chapters = Array.isArray(directoryMd.chapters) ? directoryMd.chapters : []
      const warehouse = directory.warehouse || { total: Number(directory?.pending?.total || 0), preview: [] }

      const allEntries = React.useMemo(() => chapters.flatMap((chapter, chIdx) =>
        (chapter.sections || []).map((section, secIdx) => ({
          key: chapter.id + ':' + section.key,
          chapter,
          section,
          chIdx,
          secIdx,
        }))), [chapters])
      const spreadSplit = React.useMemo(() => splitChaptersForSpread(chapters), [chapters])

      // phase: 'toc' (resting Level 1) | 'opening' | 'open' (resting Level 2) | 'closing'
      const [openedKey, setOpenedKey] = React.useState('')
      const [lastOpenedKey, setLastOpenedKey] = React.useState('')
      const [phase, setPhase] = React.useState('toc')
      const [bodySlide, setBodySlide] = React.useState({ dir: 0, tick: 0 })
      const [activeCitation, setActiveCitation] = React.useState(null)
      const [localFeedback, setLocalFeedback] = React.useState({ kind: '', text: '' })

      const stageRef = React.useRef(null)
      const tocLayerRef = React.useRef(null)
      const scrimRef = React.useRef(null)
      const shadowHostRef = React.useRef(null)
      const readerLayerRef = React.useRef(null)
      const readerBodyRef = React.useRef(null)
      const pillTrackRef = React.useRef(null)
      const pillSliderRef = React.useRef(null)

      const springRef = React.useRef(null)
      if (!springRef.current) {
        springRef.current = {
          open: createSpringValue(0, 260, 30),
          pillX: createSpringValue(0, 340, 34),
          pillW: createSpringValue(110, 340, 34),
          anchor: { top: 96, right: 320, bottom: 260, left: 26 },
          lockedHeight: 0,
          rafId: 0,
          lastTs: 0,
          pillReady: false,
        }
      }

      const currentIdx = openedKey ? allEntries.findIndex((entry) => entry.key === openedKey) : -1
      const currentEntry = currentIdx >= 0 ? allEntries[currentIdx] : null
      const prevEntry = currentIdx > 0 ? allEntries[currentIdx - 1] : null
      const nextEntry = currentIdx >= 0 && currentIdx + 1 < allEntries.length ? allEntries[currentIdx + 1] : null
      const totalSectionCount = allEntries.length
      const feedback = externalFeedback?.text ? externalFeedback : localFeedback

      React.useEffect(() => {
        setActiveCitation(null)
      }, [openedKey, directory?.revision])

      React.useEffect(() => {
        if (!localFeedback.text || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return undefined
        const timer = window.setTimeout(() => setLocalFeedback({ kind: '', text: '' }), 4000)
        return () => window.clearTimeout?.(timer)
      }, [localFeedback.text])

      const paintSpringVisuals = React.useCallback(() => {
        const st = springRef.current
        if (!st) return
        const p = Math.max(0, Math.min(1.02, st.open.x))
        const clamped = Math.max(0, Math.min(1, p))
        const inv = 1 - clamped

        const tocEl = tocLayerRef.current
        if (tocEl) {
          tocEl.style.transform = clamped > 0.002 ? ('scale(' + (1 - 0.028 * clamped).toFixed(4) + ')') : ''
          tocEl.style.opacity = clamped > 0.002 ? (1 - 0.56 * clamped).toFixed(3) : ''
        }
        const scrimEl = scrimRef.current
        if (scrimEl) {
          scrimEl.style.opacity = (0.085 * Math.sin(clamped * Math.PI)).toFixed(3)
        }
        const hostEl = shadowHostRef.current
        if (hostEl) {
          const showShadow = clamped > 0.02 && clamped < 0.985
          hostEl.classList.toggle('has-shadow', showShadow)
        }
        const readerEl = readerLayerRef.current
        if (readerEl) {
          if (clamped < 0.996) {
            const t = (st.anchor.top * inv).toFixed(1)
            const r = (st.anchor.right * inv).toFixed(1)
            const b = (st.anchor.bottom * inv).toFixed(1)
            const l = (st.anchor.left * inv).toFixed(1)
            const rad = (12 * inv + 5 * clamped).toFixed(1)
            readerEl.style.opacity = Math.min(1, clamped * 3.8).toFixed(3)
            readerEl.style.clipPath = 'inset(' + t + 'px ' + r + 'px ' + b + 'px ' + l + 'px round ' + rad + 'px)'
          } else {
            readerEl.style.opacity = '1'
            readerEl.style.clipPath = ''
          }
        }
        const bodyEl = readerBodyRef.current
        if (bodyEl) {
          if (clamped < 0.995) {
            bodyEl.style.transform = 'translateY(' + (14 * inv).toFixed(2) + 'px)'
            bodyEl.style.opacity = Math.min(1, Math.max(0, (clamped - 0.14) / 0.68)).toFixed(3)
          } else {
            bodyEl.style.transform = ''
            bodyEl.style.opacity = ''
          }
        }
        const sliderEl = pillSliderRef.current
        if (sliderEl && st.pillReady) {
          sliderEl.style.transform = 'translateX(' + st.pillX.x.toFixed(2) + 'px)'
          sliderEl.style.width = st.pillW.x.toFixed(2) + 'px'
          sliderEl.style.opacity = '1'
        }
      }, [])

      const startSpringLoop = React.useCallback(() => {
        if (!canRunFluidSpring()) return
        const st = springRef.current
        if (!st || st.rafId) return
        st.lastTs = 0
        const tick = (ts) => {
          if (!st.lastTs) st.lastTs = ts
          const dt = Math.min(0.032, Math.max(0.004, (ts - st.lastTs) / 1000))
          st.lastTs = ts
          st.open.step(dt)
          if (st.pillReady) {
            st.pillX.step(dt)
            st.pillW.step(dt)
          }
          paintSpringVisuals()
          const openDone = st.open.settled()
          const pillDone = !st.pillReady || (st.pillX.settled() && st.pillW.settled())
          if (!openDone || !pillDone) {
            st.rafId = window.requestAnimationFrame(tick)
          } else {
            st.open.x = st.open.target
            st.open.v = 0
            st.pillX.x = st.pillX.target
            st.pillX.v = 0
            st.pillW.x = st.pillW.target
            st.pillW.v = 0
            paintSpringVisuals()
            st.rafId = 0
            st.lastTs = 0
            if (st.open.target === 1) {
              st.lockedHeight = 0
              setPhase('open')
            } else {
              st.lockedHeight = 0
              setPhase('toc')
              setOpenedKey('')
            }
          }
        }
        st.rafId = window.requestAnimationFrame(tick)
      }, [paintSpringVisuals])

      React.useEffect(() => () => {
        const st = springRef.current
        if (st?.rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(st.rafId)
          st.rafId = 0
        }
      }, [])

      const captureAnchorFromElement = React.useCallback((originEl, sectionKey) => {
        const stageEl = stageRef.current
        if (!stageEl || typeof stageEl.getBoundingClientRect !== 'function') return
        const sRect = stageEl.getBoundingClientRect()
        if (!sRect || sRect.width <= 0 || sRect.height <= 0) return
        let targetEl = originEl
        if (!targetEl && tocLayerRef.current && sectionKey) {
          const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(sectionKey)
            : String(sectionKey).replace(/["\\]/g, '\\$&')
          targetEl = tocLayerRef.current.querySelector('[data-section-key="' + escaped + '"]')
        }
        if (!targetEl || typeof targetEl.getBoundingClientRect !== 'function') {
          springRef.current.anchor = { top: sRect.height * 0.25, right: sRect.width * 0.45, bottom: sRect.height * 0.55, left: 26 }
          return
        }
        const b = targetEl.getBoundingClientRect()
        springRef.current.anchor = {
          top: Math.max(0, b.top - sRect.top),
          left: Math.max(0, b.left - sRect.left),
          right: Math.max(0, sRect.right - b.right),
          bottom: Math.max(0, sRect.bottom - b.bottom),
        }
      }, [])

      // Sync Apple Segmented Control green capsule slider on active sibling section change
      const syncPillSlider = React.useCallback((snap) => {
        if (!canRunFluidSpring()) return
        const track = pillTrackRef.current
        const slider = pillSliderRef.current
        if (!track || !slider) return
        const activeBtn = track.querySelector('.sg-md-open-pill.is-active')
        if (!activeBtn) return
        const x = activeBtn.offsetLeft
        const w = activeBtn.offsetWidth
        const st = springRef.current
        if (!st || w <= 0) return
        st.pillReady = true
        if (snap) {
          st.pillX.x = st.pillX.target = x
          st.pillX.v = 0
          st.pillW.x = st.pillW.target = w
          st.pillW.v = 0
          slider.style.transform = 'translateX(' + x.toFixed(2) + 'px)'
          slider.style.width = w.toFixed(2) + 'px'
          slider.style.opacity = '1'
        } else {
          st.pillX.target = x
          st.pillW.target = w
          startSpringLoop()
        }
      }, [startSpringLoop])

      const useClientLayoutEffect = (typeof window !== 'undefined' && React.useLayoutEffect) || React.useEffect
      useClientLayoutEffect(() => {
        if (!currentEntry || !canRunFluidSpring()) return
        const snap = phase === 'opening' || !springRef.current.pillReady
        syncPillSlider(snap)
      }, [currentEntry?.key, phase, syncPillSlider])

      useClientLayoutEffect(() => {
        if (!canRunFluidSpring()) return
        if (phase === 'opening' || phase === 'closing') {
          if (phase === 'closing' && openedKey) captureAnchorFromElement(null, openedKey)
          paintSpringVisuals()
          startSpringLoop()
        }
      }, [phase, openedKey, captureAnchorFromElement, paintSpringVisuals, startSpringLoop])

      const openSectionPage = (key, options = {}) => {
        const { originEl = null, slideDir = 0 } = options
        setActiveCitation(null)
        setLastOpenedKey(key)
        if (!canRunFluidSpring()) {
          setOpenedKey(key)
          setPhase('open')
          if (slideDir) setBodySlide((prev) => ({ dir: slideDir, tick: prev.tick + 1 }))
          return
        }
        const st = springRef.current
        if (phase === 'open') {
          // Already in Level 2: sibling/pager section glide + capsule spring
          setOpenedKey(key)
          if (slideDir) setBodySlide((prev) => ({ dir: slideDir, tick: prev.tick + 1 }))
          return
        }
        // Opening from TOC (or interrupting a closing flight!)
        if (stageRef.current && !st.lockedHeight) {
          st.lockedHeight = Math.max(446, Math.round(stageRef.current.getBoundingClientRect().height || 446))
        }
        captureAnchorFromElement(originEl, key)
        st.pillReady = false
        st.open.target = 1
        if (st.open.v < 1.2) st.open.v = 1.6
        setOpenedKey(key)
        setPhase('opening')
      }

      const backToToc = React.useCallback(() => {
        setActiveCitation(null)
        if (!canRunFluidSpring()) {
          setOpenedKey('')
          setPhase('toc')
          return
        }
        const st = springRef.current
        if (stageRef.current && !st.lockedHeight) {
          st.lockedHeight = Math.max(446, Math.round(stageRef.current.getBoundingClientRect().height || 446))
        }
        if (phase === 'open') {
          st.open.x = 1
          st.open.v = 0
        }
        st.open.target = 0
        if (st.open.v > -1.2) st.open.v = -1.6
        setPhase('closing')
      }, [phase])

      React.useEffect(() => {
        if (!active || !currentEntry || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (typeof document !== 'undefined' && document.querySelector('[role="dialog"], [role="alertdialog"]')) return
          if (activeCitation) {
            setActiveCitation(null)
          } else {
            backToToc()
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [active, currentEntry, activeCitation, backToToc])

      const toggleCitation = (blockKey, citation) => {
        setActiveCitation((current) =>
          current && current.blockKey === blockKey && current.citation.eventId === citation.eventId
            ? null
            : { blockKey, citation },
        )
      }

      const isAnimating = phase === 'opening' || phase === 'closing'
      const showToc = phase !== 'open'
      const showReader = Boolean(currentEntry) && phase !== 'toc'
      const showPipeline = phase === 'toc' || phase === 'closing'
      const staticPillFallback = !canRunFluidSpring()

      const renderChapterGroup = ({ chapter, chIdx }) => {
        const sections = chapter.sections || []
        const firstSecKey = sections[0] ? (chapter.id + ':' + sections[0].key) : ''
        const chapterCiteCount = Number(chapter.citationCount ?? sections.reduce((sum, s) => sum + Number(s.citationCount ?? (s.citations || []).length), 0))
        return h('div', { key: chapter.id, className: 'sg-md-ch-grp' },
          h('button', {
            type: 'button',
            className: 'sg-md-ch-row',
            'data-testid': 'md-toc-chapter-btn',
            disabled: !firstSecKey,
            onClick: (event) => firstSecKey && openSectionPage(firstSecKey, { originEl: event.currentTarget }),
          },
          h('span', { className: 'sg-md-ch-ord' }, '第' + chapterOrdinal(chIdx + 1) + '章'),
          h('span', { className: 'sg-md-ch-name' }, chapter.title || '未命名主题'),
          chapterCiteCount > 0 ? h('span', { className: 'sg-md-toc-badge', title: chapterCiteCount + ' 条事件' }, chapterCiteCount + ' 条') : null),
          sections.map((section, secIdx) => {
            const key = chapter.id + ':' + section.key
            const citeCount = Number(section.citationCount ?? (section.citations || []).length)
            return h('button', {
              key: section.key,
              type: 'button',
              className: 'sg-md-sec-btn' + (lastOpenedKey === key ? ' is-last' : ''),
              'data-testid': 'md-toc-section-btn',
              'data-section-key': key,
              onClick: (event) => openSectionPage(key, { originEl: event.currentTarget }),
            },
            h('span', { className: 'sg-md-sec-num' }, (chIdx + 1) + '.' + (secIdx + 1)),
            h('span', { className: 'sg-md-sec-title' }, section.title || '概览'),
            citeCount > 0 ? h('span', { className: 'sg-md-toc-badge', title: citeCount + ' 条事件' }, citeCount + ' 条') : null,
            h('span', { className: 'sg-md-sec-arrow', 'aria-hidden': 'true' }, '→'))
          }))
      }

      const stageStyle = isAnimating && springRef.current?.lockedHeight
        ? { height: springRef.current.lockedHeight + 'px' }
        : undefined

      return h('div', { className: 'sg-md-shell' },
        h('style', null, MD_BOOKSHELF_STYLES),
        !headerControlsInPageHead ? h('div', { className: 'sg-md-inline-tools' },
          h(MdHeaderTools, { directoryMd, namespace, onDirectoryChanged, onFeedback: setLocalFeedback })) : null,
        feedback?.text ? h('p', {
          className: 'sg-md-action-note' + (feedback.kind === 'error' ? ' error' : ''),
          role: feedback.kind === 'error' ? 'alert' : 'status',
        }, feedback.text) : null,
        directoryMd.needsReview ? h('div', { className: 'sg-md-review-note', role: 'status' },
          '已自动隐藏 ' + Number(directoryMd.hiddenBlockCount || 1) + ' 处指向已遗忘或隐藏事件的旧引用，下次 Dreaming 会顺手清理原文残留。') : null,
        h('div', {
          className: 'sg-md-hardcover',
          'data-testid': 'stratagate-md-bookshelf',
          'data-level': showReader && phase !== 'closing' ? 'chapter' : 'toc',
        },
        h('div', {
          ref: stageRef,
          className: 'sg-md-paper-stage' + (isAnimating ? ' is-animating' : ''),
          style: stageStyle,
        },
        h('span', { className: 'sg-md-ribbon', 'aria-hidden': 'true' },
          h('svg', { viewBox: '0 0 18 36', width: 17, height: 34, focusable: 'false' },
            h('path', { d: 'M0 0h18v35l-9-7-9 7z', fill: 'currentColor' }))),

        // Level 1: Open Book TOC Layer
        showToc ? h('div', {
          ref: tocLayerRef,
          className: 'sg-md-view-layer' + (isAnimating ? ' is-overlay' : '') + (phase === 'opening' ? ' is-inactive' : ''),
          'data-testid': 'md-toc-page',
          'aria-label': '长期记忆总目录',
          'aria-hidden': phase === 'opening' ? 'true' : undefined,
        },
        chapters.length
          ? h('div', { className: 'sg-md-spread' },
            h('div', { className: 'sg-md-leaf is-left', 'data-testid': 'md-toc-left-leaf' },
              h('div', { className: 'sg-md-leaf-hdr' },
                h('h3', null, '目 录')),
              spreadSplit.left.map(renderChapterGroup),
              h('div', { className: 'sg-md-leaf-foot' },
                h('span', null, '1'))),
            h('div', { className: 'sg-md-leaf is-right', 'data-testid': 'md-toc-right-leaf' },
              h('div', { className: 'sg-md-leaf-hdr is-spacer', 'aria-hidden': 'true' },
                h('h3', null, '目 录')),
              spreadSplit.right.map(renderChapterGroup),
              h('div', { className: 'sg-md-leaf-foot' },
                h('span', null, '2'),
                h('style', null, DIRECTORY_PREVIEW_STYLES),
                h(DirectoryContextPreview, { context: directory?.context, active }))))
          : h('div', { className: 'sg-md-empty-spread' },
            h('h4', null, warehouse.total > 0 ? '长期记忆目录尚未建立' : '还没有长期记忆'),
            h('p', null, warehouse.total > 0
              ? ('下方档案托盘已有 ' + warehouse.total + ' 条新事件，可点击月亮仪唤醒键立刻整理，或打开 directory.md 自行起草。')
              : '产生长期事件后，它们会先落入下方档案托盘，再由 Dreaming 在空闲时整理入书。'),
            h('div', { style: { marginTop: '8px' } },
              h('style', null, DIRECTORY_PREVIEW_STYLES),
              h(DirectoryContextPreview, { context: directory?.context, active })))) : null,

        // Whisper-light depth scrim during spring morph
        isAnimating ? h('div', { ref: scrimRef, className: 'sg-md-scrim', 'aria-hidden': 'true' }) : null,

        // Level 2: Pure Single-Column Reader Layer wrapped in drop-shadow host
        showReader ? h('div', {
          ref: shadowHostRef,
          className: 'sg-md-reader-shadow-host' + (isAnimating ? ' is-overlay' : ''),
        },
        h('article', {
          ref: readerLayerRef,
          className: 'sg-md-view-layer sg-md-reader-wrap' + (isAnimating ? ' is-overlay' : '') + (phase === 'closing' ? ' is-inactive' : ''),
          'data-testid': 'md-chapter-reader',
          'aria-label': '章节正文书页',
        },
        h('div', { className: 'sg-md-open-hdr' },
          h('div', { className: 'sg-md-open-hdr-l' },
            h('button', {
              type: 'button',
              className: 'sg-md-back-btn',
              'data-testid': 'md-back-to-toc-btn',
              onClick: backToToc,
            }, '← 目录'),
            h('span', { className: 'sg-md-open-crumb' },
              '第' + chapterOrdinal(currentEntry.chIdx + 1) + '章 · ' + (currentEntry.chapter.title || '未命名主题'))),
          onSearchInTimeline ? h('button', {
            type: 'button',
            className: 'sg-md-head-btn',
            'data-testid': 'md-search-timeline-btn',
            onClick: () => onSearchInTimeline(currentEntry.section.title || currentEntry.chapter.title || ''),
          }, '时间线 →') : null),

        (currentEntry.chapter.sections || []).length > 1 ? h('div', { className: 'sg-md-pill-track-wrap' },
          h('nav', { ref: pillTrackRef, className: 'sg-md-pill-track', 'aria-label': '本章小节目录' },
            !staticPillFallback ? h('div', { ref: pillSliderRef, className: 'sg-md-pill-slider', style: { opacity: 0 }, 'aria-hidden': 'true' }) : null,
            (currentEntry.chapter.sections || []).map((section, secIdx) => {
              const key = currentEntry.chapter.id + ':' + section.key
              const isActive = key === currentEntry.key
              return h('button', {
                key: section.key,
                type: 'button',
                className: 'sg-md-open-pill' + (isActive ? (staticPillFallback ? ' is-active is-static-active' : ' is-active') : ''),
                'aria-current': isActive ? 'true' : undefined,
                onClick: () => {
                  if (isActive) return
                  openSectionPage(key, { slideDir: secIdx > currentEntry.secIdx ? 1 : -1 })
                },
              },
              h('span', null, (currentEntry.chIdx + 1) + '.' + (secIdx + 1)),
              h('span', null, section.title || '概览'))
            }))) : null,

        h('div', {
          key: 'body-' + currentEntry.key + '-' + bodySlide.tick,
          ref: readerBodyRef,
          className: 'sg-md-open-body' + (bodySlide.dir > 0 ? ' is-slide-next' : bodySlide.dir < 0 ? ' is-slide-prev' : ''),
        },
        h('div', { className: 'sg-md-reader-eyebrow' },
          (currentEntry.chIdx + 1) + '.' + (currentEntry.secIdx + 1) + ' · 第' + chapterOrdinal(currentEntry.chIdx + 1) + '章'),
        h('h3', { className: 'sg-md-reader-title' }, currentEntry.section.title || '概览'),
        currentEntry.secIdx === 0 && currentEntry.chapter.description
          ? h('p', { className: 'sg-md-reader-desc' }, currentEntry.chapter.description)
          : null,
        h('div', { className: 'sg-md-prose' },
          renderMdSectionBlocks(
            currentEntry.section.blocks,
            currentEntry.section.citations,
            activeCitation,
            toggleCitation,
            openEvent,
            () => setActiveCitation(null),
          )),
        h('footer', { className: 'sg-md-pager' },
          prevEntry
            ? h('button', {
              type: 'button',
              className: 'sg-md-pager-btn',
              'data-testid': 'md-prev-section-btn',
              onClick: () => openSectionPage(prevEntry.key, { slideDir: -1 }),
            }, '← ', h('span', null, (prevEntry.chIdx + 1) + '.' + (prevEntry.secIdx + 1) + ' ' + prevEntry.section.title))
            : h('button', {
              type: 'button',
              className: 'sg-md-pager-btn',
              onClick: backToToc,
            }, '← ', h('span', null, '返回目录')),
          h('span', { className: 'sg-md-folio', 'aria-hidden': 'true' },
            '— 第' + chapterOrdinal(currentEntry.chIdx + 1) + '章 · ' + (currentEntry.chIdx + 1) + '.' + (currentEntry.secIdx + 1) + ' —'),
          nextEntry
            ? h('button', {
              type: 'button',
              className: 'sg-md-pager-btn',
              'data-testid': 'md-next-section-btn',
              onClick: () => openSectionPage(nextEntry.key, { slideDir: 1 }),
            }, h('span', null, (nextEntry.chIdx + 1) + '.' + (nextEntry.secIdx + 1) + ' ' + nextEntry.section.title), ' →')
            : h('button', {
              type: 'button',
              className: 'sg-md-pager-btn',
              onClick: backToToc,
            }, h('span', null, '读完返回目录'), ' ↩'))))) : null)),

        // Option A Illustrated Physical Pipeline docked below Level 1 TOC
        showPipeline ? h(IllustratedPipeline, {
          warehouse,
          namespace,
          revision: directory?.revision || '',
          initialRun: directory?.dreaming,
          initialSchedule: directory?.dreamingSchedule,
          active,
          openEvent,
          onDirectoryChanged,
          onOpenDreamingSession,
          onOpenDreamingPage,
        }) : null)
    }

    function TopicDirectory({ directory, namespace, active = true, openEvent, onDirectoryChanged, onSearchInTimeline, onOpenDreamingSession, onOpenDreamingPage, headerControlsInPageHead = false, externalFeedback = null }) {
      const [pendingOpen, setPendingOpen] = React.useState(false)
      const [invalidatedRevision, setInvalidatedRevision] = React.useState(null)
      const [expandRequest, setExpandRequest] = React.useState(0)
      const [selectedSection, setSelectedSection] = React.useState('')
      const chaptersRef = React.useRef(null)
      const leafRef = React.useRef(null)
      const readerTrackRef = React.useRef(null)
      const stickyAnchorRef = React.useRef(null)
      const revision = directory?.revision || ''
      const blocked = invalidatedRevision === revision
      // A successful dashboard read is a fresh snapshot even if content changed
      // away and back to the same hash before the refresh completed.
      React.useEffect(() => { setInvalidatedRevision(null) }, [directory])
      const pageRevision = blocked ? '' : revision
      const invalidate = React.useCallback(() => { setInvalidatedRevision(revision); return onDirectoryChanged?.() }, [revision, onDirectoryChanged])
      const topics = directory?.topics || []
      const pendingTotal = Number(directory?.pending?.total || 0)
      // The pending list is exactly the set of events with no topic yet, and it
      // is the set Dreaming can re-file. Section-coverage gaps are not listed by
      // this read, so they must not inflate the count.
      const unassignedTotal = pendingTotal
      const firstSection = topics.flatMap((topic) => topicSections(topic).map((part) => ({ topic, part })))[0]
      const openSection = selectedSection
      const useReaderLayoutEffect = (typeof window !== 'undefined' && React.useLayoutEffect) || React.useEffect
      useReaderLayoutEffect(() => {
        if (typeof window === 'undefined' || typeof ResizeObserver !== 'function') return undefined
        const leaf = leafRef.current
        const track = readerTrackRef.current
        const anchor = stickyAnchorRef.current
        if (!leaf || !track || !anchor) return undefined
        let frame = 0
        const sync = () => {
          frame = 0
          const wide = track.offsetWidth > 0 && getComputedStyle(track).display !== 'none'
          if (!wide) {
            leaf.style.removeProperty('--sg-reader-top')
            leaf.style.removeProperty('--sg-reader-left')
            leaf.style.removeProperty('--sg-reader-width')
            leaf.style.removeProperty('--sg-reader-max-height')
            track.style.removeProperty('min-height')
            return
          }
          const left = track.offsetLeft
          const width = track.offsetWidth
          const trackStyle = getComputedStyle(track)
          const padLeft = parseFloat(trackStyle.paddingLeft) || 0
          const padRight = parseFloat(trackStyle.paddingRight) || 0
          const openBody = leaf.querySelector('.sg-directory-fold.open > .sg-directory-fold-inner > .sg-topic-section-body')
          const bodyHeight = openBody ? openBody.offsetHeight : 0
          const anchorTop = anchor.offsetTop
          const foot = leaf.querySelector('.sg-toc-foot')
          const footBottom = foot ? (foot.offsetTop + foot.offsetHeight) : ((chaptersRef.current?.offsetTop || 0) + (chaptersRef.current?.offsetHeight || 0))
          const leftTrackSpan = Math.max(0, footBottom - track.offsetTop)
          const maxOffset = Math.max(0, leftTrackSpan - bodyHeight)
          const offset = openBody ? Math.max(0, Math.min(anchorTop, maxOffset)) : 0
          const readerTopInViewport = Math.max(14, Math.round(track.getBoundingClientRect().top + offset))
          const readerMaxHeight = Math.max(320, Math.floor(window.innerHeight - readerTopInViewport - 24))
          leaf.style.setProperty('--sg-reader-left', (left + padLeft) + 'px')
          leaf.style.setProperty('--sg-reader-width', Math.max(0, width - padLeft - padRight) + 'px')
          leaf.style.setProperty('--sg-reader-top', (track.offsetTop + offset) + 'px')
          leaf.style.setProperty('--sg-reader-max-height', readerMaxHeight + 'px')
          if (openBody && bodyHeight > 0) track.style.minHeight = (offset + bodyHeight) + 'px'
          else track.style.removeProperty('min-height')
        }
        const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync) }
        const onScroll = (event) => {
          const target = event?.target
          if (target instanceof Element && target.closest('.sg-topic-section-body, .sg-book-preview')) return
          schedule()
        }
        sync()
        const ro = new ResizeObserver(schedule)
        ro.observe(leaf)
        ro.observe(track)
        const openBody = leaf.querySelector('.sg-directory-fold.open > .sg-directory-fold-inner > .sg-topic-section-body')
        if (openBody) ro.observe(openBody)
        window.addEventListener('scroll', onScroll, { capture: true, passive: true })
        window.addEventListener('resize', schedule, { passive: true })
        return () => {
          if (frame) window.cancelAnimationFrame(frame)
          ro.disconnect()
          window.removeEventListener('scroll', onScroll, { capture: true })
          window.removeEventListener('resize', schedule)
        }
      }, [selectedSection, topics.length, pendingOpen, blocked])
      const hasMdModel = hasDirectoryMdModel(directory)
      return h('section', { className: 'sg-topic-directory', 'data-testid': 'stratagate-topic-directory', 'aria-label': '主题目录' },
        blocked ? h('p', { className: 'sg-topic-read-error', role: 'status' }, '目录已有更新，正在重新读取。', h('button', { type: 'button', onClick: onDirectoryChanged }, '重新读取目录')) : null,
        hasMdModel
          ? h('div', { hidden: blocked }, h(MdBookshelf, {
            directory,
            namespace,
            active: active && !blocked,
            openEvent,
            onDirectoryChanged: invalidate,
            onSearchInTimeline,
            onOpenDreamingSession,
            onOpenDreamingPage,
            headerControlsInPageHead,
            externalFeedback,
          }))
          : h('div', { hidden: blocked }, h(TopicBootstrapNotice, { directory }),
          !directory ? h('p', { className: 'sg-topic-empty', role: 'status' }, '暂时无法读取主题目录，请稍后重新打开。') : !topics.length && !pendingTotal ? h('div', { className: 'sg-topic-empty' }, h('h3', null, '还没有长期记忆'), h('p', null, '产生长期事件后，主题会在这里逐步归类成目录。')) : null,
          topics.length || pendingTotal ? h('div', { className: 'sg-how' }, h('i', { className: 'sg-sw moss', 'aria-hidden': 'true' }), '目录一直带着', h('span', { 'aria-hidden': 'true' }, '→'), h('i', { className: 'sg-sw lib', 'aria-hidden': 'true' }), '需要时翻到具体事件') : null,
          h('div', { className: 'sg-book' },
            topics.length || pendingTotal ? h('span', { className: 'sg-book-ribbon', 'aria-hidden': 'true' },
              h('svg', { viewBox: '0 0 18 36', width: 17, height: 34, focusable: 'false' },
                h('path', { d: 'M0 0h18v35l-9-7-9 7z', fill: 'currentColor' }))) : null,
            h('div', { className: 'sg-leaf', ref: leafRef },
            h('h3', { className: 'sg-toc-title' }, '目录'),
            h('div', { ref: chaptersRef, className: 'sg-topic-chapters' }, topics.map((topic, index) => h(TopicChapter, { key: topic.id, topic, number: index + 1, namespace, revision: pageRevision, active: active && !blocked, openEvent, onDirectoryChanged: invalidate, expandRequest, openSection, onSectionToggle: (key, part) => setSelectedSection((current) => current === key ? '' : key) }))),
            // The right page shows the first section's title and prose until a
            // section is clicked; this avoids a blank page without prefetching
            // event rows before the user asks for them.
            h('div', { className: 'sg-reader-track', ref: readerTrackRef },
              h('div', { className: 'sg-reader-sticky-anchor', ref: stickyAnchorRef, 'aria-hidden': 'true' }),
              !selectedSection && firstSection ? h('div', { className: 'sg-book-preview', 'aria-label': '默认打开的章节' },
                h('div', { className: 'sg-leaf-head' },
                  h('span', { className: 'sg-leaf-k' }, '1.1 · ' + Number(firstSection.part.sourceEventCount || 0) + ' 条事件'),
                  h('h3', null, firstSection.part.uiTitle)),
                h('div', { className: 'sg-leaf-sum' },
                  (firstSection.part.paragraphs || []).some((paragraph) => paragraph.text && paragraph.text.trim())
                    ? (firstSection.part.paragraphs || []).map((paragraph, paragraphIndex) => paragraph.text && paragraph.text.trim() ? h('div', { key: paragraphIndex, className: 'sg-topic-overview-text' }, renderTopicProse(paragraph.text)) : null)
                    : h('p', null, '这一节暂时没有概要，点下方按钮或左侧任意小节可翻看原事件。')),
                h('div', { className: 'sg-reader-cta-row' },
                  h('button', { type: 'button', className: 'sg-reader-open-btn', onClick: () => setSelectedSection(firstSection.topic.id + ':' + firstSection.part.uiKey) },
                    Number(firstSection.part.sourceEventCount || 0) > 0 ? '翻看本节 ' + Number(firstSection.part.sourceEventCount) + ' 条事件 →' : '打开本节 →')),
                h('div', { className: 'sg-leaf-folio', 'aria-hidden': 'true' }, '— 第一章 · 1.1 —')) : null),
            // Pending events stay reachable through the existing lightweight
            // disclosure; CSS hides the old "待整理 N 条" label in the book.
            unassignedTotal ? h('section', { className: 'sg-topic-pending', 'aria-label': '待归类事件' },
              h('div', { className: 'sg-topic-pending-heading' },
                h('button', { type: 'button', className: 'sg-topic-pending-toggle', 'aria-expanded': pendingOpen, 'aria-controls': 'sg-topic-pending-events', onClick: () => setPendingOpen((value) => !value) }, h('span', { className: 'sg-topic-pending-label' }, '待归类'), h('span', null, unassignedTotal + ' 条'), h('span', { className: 'sg-directory-chevron', 'aria-hidden': 'true' }, '›'))),
              h(DirectoryFold, { open: pendingOpen, id: 'sg-topic-pending-events' }, h('p', null, '这些记忆尚未形成稳定主题，仍可直接查看原事件。'), h(TopicEventList, { namespace, revision: pageRevision, topicId: 'pending', total: pendingTotal, active: active && !blocked && pendingOpen, openEvent, onDirectoryChanged: invalidate, expandLabel: '查看全部待归类', collapseLabel: '收起待归类事件' }))) : null,
            h('div', { className: 'sg-toc-foot sg-leaf-foot' },
              topics.length ? h('span', { className: 'sg-toc-foot-meta' }, directory?.dreaming?.status === 'completed' && directory?.dreaming?.updatedAt ? '最近 Dreaming ' + eventDayKey(directory.dreaming.updatedAt) : '共 ' + topics.length + ' 章') : null,
              h('style', null, DIRECTORY_PREVIEW_STYLES), h(DirectoryContextPreview, { context: blocked ? '' : directory?.context, active }))))))
    }

    function LongTermPage({ events, eventPage, graph, graphSettings = {}, project, query, setQuery, openEvent, namespace, focusNodeId, onFocusHandled, topicDirectory, onDirectoryChanged, extractionGap = false, active = true, refresh, onOpenDreamingSession, onOpenDreamingPage }) {
      const graphVisible = graphSettings.enabled === true || graphSettings.noticeSeen !== true
      const [mode, setMode] = React.useState('topics')
      const [selectedNodeId, setSelectedNodeId] = React.useState('')
      const [selectedEventId, setSelectedEventId] = React.useState('')
      const [graphNodeLimit, setGraphNodeLimit] = React.useState(100)
      const [eventFilters, setEventFilters] = React.useState({ time: '', node: '', type: '', status: '' })
      const [nodeType, setNodeType] = React.useState('')
      const [nodeTag, setNodeTag] = React.useState('')
      const [filtersOpen, setFiltersOpen] = React.useState(false)
      const [fullScreen, setFullScreen] = React.useState(false)
      const [graphMenuOpen, setGraphMenuOpen] = React.useState(false)
      const graphMenuRef = React.useRef(null)
      const debouncedQuery = useDebouncedValue(query)
      const timelineParams = mode === 'timeline' ? {
        timeline: 'true',
        ...(debouncedQuery.trim() ? { q: debouncedQuery.trim() } : {}),
        ...(eventFilters.time ? { time: eventFilters.time } : {}),
        ...(eventFilters.node ? { participant: eventFilters.node } : {}),
        ...(eventFilters.type ? { eventType: eventFilters.type } : {}),
        ...(eventFilters.status ? { eventStatus: eventFilters.status } : {}),
      } : {}
      const pagedEvents = usePagedMemory({ namespace, kind: 'events', initialItems: events, initialPage: eventPage, fallbackLimit: 40, extraParams: timelineParams, reloadOnParamsChange: mode === 'timeline' })
      const timelineEvents = pagedEvents.items
      const nodes = graph.nodes || []; const edges = graph.edges || []; const clusters = graph.clusters || []; const normalized = query.trim().toLocaleLowerCase()
      const nodeImportance = React.useMemo(() => graphNodeImportance(nodes, edges, project), [nodes, edges, project])
      const nodeTags = [...new Set(nodes.flatMap((node) => node.tags || []))].sort((left, right) => left.localeCompare(right))
      React.useEffect(() => {
        if (!graphVisible || !focusNodeId || !nodes.some((node) => node.id === focusNodeId)) return
        setMode('graph')
        setNodeType('')
        setNodeTag('')
        const rank = [...nodes].sort((left, right) => (nodeImportance.get(right.id)?.score || 0) - (nodeImportance.get(left.id)?.score || 0)).findIndex((node) => node.id === focusNodeId)
        if (rank >= 0) setGraphNodeLimit((current) => Math.max(current, rank + 1))
        setSelectedNodeId(focusNodeId)
        setFullScreen(true)
        onFocusHandled?.()
      }, [graphVisible, focusNodeId, nodes, nodeImportance, onFocusHandled])
      React.useEffect(() => {
        if (!fullScreen || !active) return undefined
        const previous = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (document.querySelector('.sg-long-explorer .sg-info-trigger[aria-expanded="true"]')) return
          setFullScreen(false)
          setFiltersOpen(false)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => { document.body.style.overflow = previous; window.removeEventListener('keydown', onKeyDown) }
      }, [fullScreen, active])
      React.useEffect(() => {
        if (!graphMenuOpen) return undefined
        const onPointerDown = (event) => {
          if (!graphMenuRef.current?.contains(event.target)) setGraphMenuOpen(false)
        }
        const onKeyDown = (event) => { if (event.key === 'Escape') setGraphMenuOpen(false) }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown) }
      }, [graphMenuOpen])
      const visibleNodes = nodes.filter((node) => node.status !== 'archived').filter((node) => !nodeType || node.type === nodeType).filter((node) => !nodeTag || (node.tags || []).includes(nodeTag)).filter((node) => !normalized || JSON.stringify(node).toLocaleLowerCase().includes(normalized))
      const visibleGraphIds = new Set(visibleNodes.map((node) => node.id))
      const displayedGraphIds = new Set([...visibleNodes].sort((left, right) => (nodeImportance.get(right.id)?.score || 0) - (nodeImportance.get(left.id)?.score || 0)).slice(0, graphNodeLimit).map((node) => node.id))
      const activeEdges = edges.filter((edge) => edge.status === 'active' && visibleGraphIds.has(edge.fromNodeId) && visibleGraphIds.has(edge.toNodeId))
      const displayedEdgeCount = activeEdges.filter((edge) => displayedGraphIds.has(edge.fromNodeId) && displayedGraphIds.has(edge.toNodeId)).length
      const displayedNodeCount = Math.min(graphNodeLimit, visibleNodes.length)
      const countText = (shown, total, unit) => (shown === total ? String(total) : shown + ' / ' + total) + ' ' + unit
      const resultCount = mode === 'graph'
        ? countText(displayedNodeCount, visibleNodes.length, '个节点') + ' · ' + countText(displayedEdgeCount, activeEdges.length, '条关系')
        : countText(timelineEvents.length, pagedEvents.page.total, '条事件')
      const selectEvent = (id) => { setSelectedEventId(id); setMode('timeline') }
      const selectNode = (id) => { setSelectedNodeId(id); setMode('graph') }
      const openExplorer = () => {
        if (mode === 'graph' && !selectedNodeId && visibleNodes[0]) setSelectedNodeId(visibleNodes[0].id)
        if (mode === 'timeline' && !selectedEventId && timelineEvents[0]) setSelectedEventId(timelineEvents[0].id)
        setFiltersOpen(true)
        setFullScreen(true)
      }
      const migrationNotice = graphMigrationNotice(graph.migration)
      const activeFilterCount = mode === 'graph' ? Number(Boolean(nodeType)) + Number(Boolean(nodeTag)) : Object.values(eventFilters).filter(Boolean).length
      const filterControls = mode === 'graph'
        ? h('div', { className: 'sg-filterbar' }, h('select', { value: nodeType, onChange: (event) => setNodeType(event.target.value), 'aria-label': '节点类型' }, h('option', { value: '' }, '全部节点类型'), Object.entries(NODE_META).map(([value, meta]) => h('option', { key: value, value }, meta[0]))), h('select', { value: nodeTag, onChange: (event) => setNodeTag(event.target.value), 'aria-label': '语义标签' }, h('option', { value: '' }, '全部语义标签'), nodeTags.map((tag) => h('option', { key: tag, value: tag }, tag))))
        : h('div', { className: 'sg-filterbar' },
          h('select', { value: eventFilters.time, onChange: (event) => setEventFilters({ ...eventFilters, time: event.target.value }), 'aria-label': '时间范围' }, h('option', { value: '' }, '全部时间'), h('option', { value: 'today' }, '今天'), h('option', { value: 'week' }, '本周'), h('option', { value: 'unknown' }, '发生时间未知')),
          h('select', { value: eventFilters.node, onChange: (event) => setEventFilters({ ...eventFilters, node: event.target.value }), 'aria-label': '参与实体' }, h('option', { value: '' }, '全部实体'), nodes.map((node) => h('option', { key: node.id, value: node.id }, node.name))),
          h('select', { value: eventFilters.type, onChange: (event) => setEventFilters({ ...eventFilters, type: event.target.value }), 'aria-label': '事件类型' }, h('option', { value: '' }, '全部类型'), Object.entries(EVENT_TYPE_TEXT).map(([value, label]) => h('option', { key: value, value }, label))),
          h('select', { value: eventFilters.status, onChange: (event) => setEventFilters({ ...eventFilters, status: event.target.value }), 'aria-label': '事件状态' }, h('option', { value: '' }, '全部状态'), Object.entries(EVENT_STATUS_TEXT).map(([value, label]) => h('option', { key: value, value }, label))))
      // The page header carries the two real views; the graph keeps its own "+"
      // entry and only reappears as a segment once the user has turned it on.
      // The graph is off by default: only its "+" entry shows until the user
      // explicitly enables it, so no graph label appears in the segment.
      const longTabs = [['topics', '目录'], ...(graphSettings.enabled === true ? [['graph', '知识图谱']] : []), ['timeline', '时间线']]
      const tabButton = ([id, label]) => h('button', { key: id, type: 'button', className: mode === id ? 'active' : '', 'aria-current': mode === id ? 'page' : undefined, 'aria-pressed': mode === id, 'aria-label': id === 'graph-add' ? '重新打开知识图谱' : label, onClick: () => { setMode(id === 'graph-add' ? 'graph' : id); setGraphMenuOpen(id === 'graph-add' || (id === 'graph' && graphSettings.enabled !== true && graphSettings.noticeSeen !== true)); if (id === 'topics') { setFullScreen(false); setFiltersOpen(false) } } }, label)
      const graphMenu = h('div', { ref: graphMenuRef, className: 'sg-graph-menu' }, h('button', { type: 'button', className: 'sg-graph-menu-trigger', 'aria-label': '知识图谱设置', 'aria-expanded': graphMenuOpen, onClick: () => setGraphMenuOpen((value) => !value) }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' }, h('path', { d: 'M12 5v14M5 12h14', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }))), graphMenuOpen ? h('div', { className: 'sg-graph-menu-popover' }, h(GraphControlPanel, { state: graphSettings, refresh, page: true, onOpenGraph: () => { setGraphMenuOpen(false); setMode('graph') }, onGraphHidden: () => { setGraphMenuOpen(false); setMode('topics') } })) : null)
      const tabChildren = [...longTabs.map(tabButton), graphMenu]
      const mdChapterCount = topicDirectory?.directoryMd?.chapters?.length || 0
      const headerChapterCount = mdChapterCount || topicDirectory?.topics?.length || 0
      const headerWarehouseCount = Number(topicDirectory?.warehouse?.total ?? topicDirectory?.pending?.total ?? 0)
      const hasMdModel = hasDirectoryMdModel(topicDirectory)
      const [mdHeaderFeedback, setMdHeaderFeedback] = React.useState({ kind: '', text: '' })
      React.useEffect(() => {
        if (!mdHeaderFeedback.text || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return undefined
        const timer = window.setTimeout(() => setMdHeaderFeedback({ kind: '', text: '' }), 4000)
        return () => window.clearTimeout?.(timer)
      }, [mdHeaderFeedback.text])
      const searchInTimeline = (term) => {
        if (typeof term === 'string') setQuery?.(term)
        setMode('timeline')
      }
      return h('section', { className: 'sg-long-explorer ' + (fullScreen ? 'fullscreen' : ''), 'aria-label': fullScreen ? '长期记忆全屏探索' : '长期记忆浏览' },
        h('div', { className: 'sg-pg-head' },
          h('div', { className: 'sg-pg-title' },
            h('h2', null, '长期记忆'),
            mode === 'topics' && !hasMdModel && (headerChapterCount > 0 || headerWarehouseCount > 0)
              ? h('span', { className: 'sg-pg-tag' },
                (headerChapterCount > 0 ? headerChapterCount + ' 个主题' : '尚无章节')
                + (headerWarehouseCount > 0 ? (' · ' + headerWarehouseCount + ' 条待归类') : ''))
              : null),
          h('span', { className: 'sg-pg-end' },
            mode === 'topics' && hasMdModel
              ? h(MdHeaderTools, {
                directoryMd: topicDirectory?.directoryMd,
                namespace,
                onDirectoryChanged,
                onFeedback: setMdHeaderFeedback,
              })
              : null,
            h('nav', { className: 'sg-long-tabs sg-seg', 'aria-label': '长期记忆视角' }, tabChildren))),
        h('div', { hidden: mode !== 'topics' }, h(TopicDirectory, { directory: topicDirectory, namespace, active: active && mode === 'topics', openEvent, onDirectoryChanged, onSearchInTimeline: searchInTimeline, onOpenDreamingSession, onOpenDreamingPage, headerControlsInPageHead: true, externalFeedback: mdHeaderFeedback })),
        mode === 'topics' ? null : h(React.Fragment, null,
        mode === 'graph' && migrationNotice ? h('p', { className: 'sg-muted' }, migrationNotice) : null,
        mode === 'timeline' && extractionGap ? h('p', { className: 'sg-muted' }, '部分对话尚未形成长期记忆，暂不能通过长期记忆检索。') : null,
        h('div', { className: 'sg-long-toolbar' },
          h(SearchBox, { value: query, onChange: setQuery, placeholder: mode === 'graph' ? '搜索人物、项目、概念…' : '搜索事件…' }),
          h('button', { type: 'button', className: 'sg-toolbar-button', 'aria-expanded': filtersOpen ? 'true' : 'false', onClick: () => setFiltersOpen(!filtersOpen) }, '筛选 ▾', activeFilterCount ? h('span', { className: 'sg-active-filter-count' }, activeFilterCount) : null),
          mode === 'graph' && graphNodeLimit < visibleNodes.length ? h('button', { type: 'button', className: 'sg-toolbar-button', onClick: () => setGraphNodeLimit((current) => Math.min(visibleNodes.length, current + 100)) }, '再显示 100 个') : null,
          h('button', { type: 'button', className: 'sg-toolbar-button', onClick: fullScreen ? () => { setFullScreen(false); setFiltersOpen(false) } : openExplorer }, fullScreen ? '退出全屏' : '⛶ 全屏查看' + (mode === 'graph' ? '图谱' : '时间线'))),
        h('div', { className: 'sg-toolbar-count' }, resultCount),
        filtersOpen ? filterControls : null,
        mode === 'graph'
          ? h('div', { className: 'sg-long-layout ' + (fullScreen ? '' : 'sg-summary-layout'), 'aria-disabled': !graphSettings.enabled, inert: !graphSettings.enabled ? '' : undefined, style: !graphSettings.enabled ? { filter: 'grayscale(1)', opacity: 0.4, pointerEvents: 'none' } : undefined },
            h(GraphCanvas, { nodes: visibleNodes, edges, clusters, importance: nodeImportance, selectedId: selectedNodeId, onSelect: setSelectedNodeId, nodeLimit: graphNodeLimit, showSummary: !fullScreen, onViewDetails: openExplorer }),
            fullScreen ? h(NodeDetailPanel, { node: nodes.find((node) => node.id === selectedNodeId), nodes, edges, events, onEvent: selectEvent }) : null)
          : h(React.Fragment, null,
            h('div', { className: 'sg-long-layout ' + (fullScreen ? 'sg-timeline-layout' : 'sg-summary-layout') },
              h(TimelineList, { events: timelineEvents, nodes, onSelect: setSelectedEventId, selectedId: selectedEventId, floating: !fullScreen, onNode: selectNode, openSource: openEvent, dreaming: topicDirectory?.dreaming }),
              fullScreen ? h(EventDetailPanel, { event: timelineEvents.find((event) => event.id === selectedEventId), nodes, events: timelineEvents, onNode: selectNode, openSource: openEvent }) : null),
            h(Pagination, { page: pagedEvents.page, loading: pagedEvents.loading, error: pagedEvents.error, onOffset: pagedEvents.loadOffset }))))
    }

