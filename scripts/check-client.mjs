import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { checkFeedbackPolicy } from './check-feedback-policy.mjs'

export const CLIENT_MODULES = [
  '01-navigation-and-styles.js',
  '02-chat-citations-and-feed.js',
  '03-graph-and-event-widgets.js',
  '04-topics-dreaming-long-term.js',
  '05-short-term-and-daily-notes.js',
  '06-import-more-and-support.js',
  '07-profile-and-settings.js',
  '08-overview-shell-and-entry.js',
]

// Semantic error codes that catch real bugs in untyped JS without forcing
// artificial type annotations on dynamic React/DOM objects:
// 2300/2451: Duplicate identifier / redeclared block-scoped variable
// 2304/2552: Cannot find name (undeclared variable or function typo)
// 2364: Invalid left-hand side of assignment
// 2554/2555: Wrong number of arguments to function call
// 2588: Cannot assign to 'x' because it is a constant
const ENFORCED_SEMANTIC_CODES = new Set([2300, 2304, 2364, 2451, 2552, 2554, 2555, 2588])

function normalizeLf(text) {
  return text.replaceAll('\r\n', '\n')
}

export function loadClientSegments(root) {
  const clientDir = join(root, 'src', 'client')
  const segments = []
  let currentLine = 1
  for (const name of CLIENT_MODULES) {
    const filePath = join(clientDir, name)
    if (!existsSync(filePath)) {
      throw new Error(`Missing modular client file: src/client/${name}`)
    }
    const content = readFileSync(filePath, 'utf8')
    const lineCount = normalizeLf(content).split('\n').length - (content.endsWith('\n') ? 1 : 0)
    segments.push({
      name,
      filePath,
      content,
      startLine: currentLine,
      endLine: currentLine + lineCount - 1,
      lineCount,
      mtimeMs: statSync(filePath).mtimeMs,
    })
    currentLine += lineCount
  }
  return segments
}

export function mapLineToSegment(segments, line1Based) {
  for (const seg of segments) {
    if (line1Based >= seg.startLine && line1Based <= seg.endLine) {
      return {
        moduleName: seg.name,
        moduleLine: line1Based - seg.startLine + 1,
      }
    }
  }
  const last = segments[segments.length - 1]
  return {
    moduleName: last ? last.name : 'client.js',
    moduleLine: line1Based,
  }
}

export function syncOrVerifyClientModules(root, { forceSync = false } = {}) {
  const clientPath = join(root, 'src', 'client.js')
  const segments = loadClientSegments(root)
  const assembled = segments.map((s) => s.content).join('')
  const current = existsSync(clientPath) ? readFileSync(clientPath, 'utf8') : ''

  if (normalizeLf(assembled) !== normalizeLf(current)) {
    const clientMtime = existsSync(clientPath) ? statSync(clientPath).mtimeMs : 0
    const maxSegmentMtime = Math.max(...segments.map((s) => s.mtimeMs))
    if (forceSync || maxSegmentMtime >= clientMtime) {
      writeFileSync(clientPath, assembled, 'utf8')
    } else {
      throw new Error(
        'src/client.js was edited directly and is out of sync with src/client/*.js. ' +
        'Please edit the modular files under src/client/ (see docs/ui-map.md) and run "node scripts/check-client.mjs --sync".',
      )
    }
  }
  return { clientPath, segments, source: assembled }
}

export function checkCssDesignTokens(source, segments) {
  const defined = new Set([...source.matchAll(/(--(?:sg|sgm)-[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]))
  const lines = normalizeLf(source).split('\n')
  const errors = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const match of line.matchAll(/var\(\s*(--(?:sg|sgm)-[a-zA-Z0-9_-]+)/g)) {
      const token = match[1]
      if (!defined.has(token)) {
        const loc = mapLineToSegment(segments, i + 1)
        errors.push(`src/client/${loc.moduleName}:${loc.moduleLine} uses undefined CSS design token "${token}". Check docs/ui-map.md for valid --sg-* tokens.`)
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Client CSS token check failed:\n  ` + errors.join('\n  '))
  }
}

// Inspect CSS inside strings, not JavaScript object properties. Offsets are kept
// in the original source so diagnostics point at the modular client file.
export function checkResponsiveTypographyBounds(source, segments) {
  const declarations = []
  const cssTexts = []
  const sf = ts.createSourceFile('client.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const start = node.getStart(sf) + 1
      cssTexts.push({ text: source.slice(start, node.getEnd() - (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1)), start })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  // Also accept a standalone stylesheet for focused tests and other callers.
  if (!cssTexts.length && /^\s*(?:[.#:[*]|[a-zA-Z][\w-]*\s*\{)/.test(source)) cssTexts.push({ text: source, start: 0 })
  for (const css of cssTexts) {
    const text = css.text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    const pattern = /(?:\{|;)\s*(--[\w-]+|font-size|font)\s*:\s*([^;{}]+)/gi
    for (const match of text.matchAll(pattern)) {
      const offset = css.start + match.index + match[0].indexOf(match[1])
      declarations.push({ name: match[1].startsWith('--') ? match[1] : match[1].toLowerCase(), value: match[2], line: source.slice(0, offset).split('\n').length })
    }
  }
  const definitions = new Map()
  for (const declaration of declarations) {
    if (declaration.name.startsWith('--')) {
      if (!definitions.has(declaration.name)) definitions.set(declaration.name, [])
      definitions.get(declaration.name).push(declaration)
    }
  }
  const relevant = new Set(declarations.filter((d) => d.name === 'font' || d.name === 'font-size'))
  const queue = [...relevant]
  for (const declaration of queue) {
    for (const match of declaration.value.matchAll(/\bvar\(\s*(--[\w-]+)/gi)) {
      for (const definition of definitions.get(match[1]) || []) {
        if (!relevant.has(definition)) { relevant.add(definition); queue.push(definition) }
      }
    }
  }
  const fluid = /(?<![\w-])(?:\d*\.\d+|\d+\.?\d*)(?:vw|vh|vi|vb|vmin|vmax|svw|lvw|dvw|svh|lvh|dvh|cqw|cqh|cqi|cqb|cqmin|cqmax)(?![\w-])/i
  const numeric = /^\s*([+]?(?:\d*\.\d+|\d+\.?\d*))([a-z%]+)\s*$/i
  function inspect(value, bounded = false) {
    let unbounded = false
    let ratio = false
    let remaining = ''
    for (let i = 0; i < value.length;) {
      const fn = /^[a-zA-Z_-][\w-]*\s*\(/.exec(value.slice(i))
      if (!fn) { remaining += value[i++]; continue }
      const open = i + fn[0].length - 1
      let depth = 1, end = open + 1
      for (; end < value.length && depth; end++) {
        if (value[end] === '(') depth++
        else if (value[end] === ')') depth--
      }
      if (depth) { remaining += value.slice(i); break }
      const inner = value.slice(open + 1, end - 1)
      const args = []
      let start = 0, nested = 0
      for (let j = 0; j < inner.length; j++) {
        if (inner[j] === '(') nested++
        else if (inner[j] === ')') nested--
        else if (inner[j] === ',' && !nested) { args.push(inner.slice(start, j)); start = j + 1 }
      }
      args.push(inner.slice(start))
      const name = fn[0].slice(0, fn[0].indexOf('(')).trim().toLowerCase()
      const capped = name === 'clamp' && args.length === 3 && !fluid.test(args[2]) && !/\bvar\s*\(/i.test(args[2])
        || name === 'min' && args.length >= 2 && args.some((arg) => !fluid.test(arg) && !/\bvar\s*\(/i.test(arg))
      if (name === 'clamp' && args.length === 3 && fluid.test(args[1])) {
        const min = numeric.exec(args[0]), max = numeric.exec(args[2])
        if (min && max && min[2].toLowerCase() === max[2].toLowerCase() && Number(min[1]) > 0 && Number(max[1]) / Number(min[1]) > 1.5001) ratio = true
      }
      const result = inspect(inner, bounded || capped)
      unbounded ||= result.unbounded
      ratio ||= result.ratio
      i = end
    }
    return { unbounded: unbounded || (!bounded && fluid.test(remaining)), ratio }
  }
  const errors = []
  for (const declaration of relevant) {
    if (!fluid.test(declaration.value)) continue
    const result = inspect(declaration.value)
    const loc = mapLineToSegment(segments, declaration.line)
    const reason = [result.unbounded && '流动字号未封顶', result.ratio && '伸缩倍率超过 1.5×'].filter(Boolean).join('；')
    if (reason) errors.push(`src/client/${loc.moduleName}:${loc.moduleLine} ${declaration.name}: ${reason}。普通固定 px 字号或布局宽高不受此限制。`)
  }
  if (errors.length) throw new Error('Client responsive typography check failed:\n  ' + errors.join('\n  '))
}

export function checkClientTypeScriptDiagnostics(clientPath, segments) {
  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: false,
  }
  const program = ts.createProgram([clientPath], options)
  const sf = program.getSourceFile(clientPath)
  if (!sf) throw new Error(`TypeScript could not load ${clientPath}`)

  const syntactic = program.getSyntacticDiagnostics(sf)
  const semantic = program.getSemanticDiagnostics(sf).filter((d) => ENFORCED_SEMANTIC_CODES.has(d.code))
  const all = [...syntactic, ...semantic]

  if (all.length > 0) {
    const formatted = all.map((d) => {
      const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 }
      const line1 = pos.line + 1
      const col1 = pos.character + 1
      const loc = mapLineToSegment(segments, line1)
      const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ')
      return `src/client/${loc.moduleName}:${loc.moduleLine}:${col1} (client.js:${line1}) TS${d.code}: ${msg}`
    })
    throw new Error(`Client static check failed (${all.length} issue${all.length === 1 ? '' : 's'}):\n  ` + formatted.join('\n  '))
  }
}

export function checkClient(root = fileURLToPath(new URL('../', import.meta.url)), options = {}) {
  const { clientPath, segments, source } = syncOrVerifyClientModules(root, options)
  checkFeedbackPolicy(root)
  checkCssDesignTokens(source, segments)
  checkResponsiveTypographyBounds(source, segments)
  checkClientTypeScriptDiagnostics(clientPath, segments)
  return { modules: segments.length, lines: segments[segments.length - 1]?.endLine || 0 }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const forceSync = process.argv.includes('--sync')
  const root = fileURLToPath(new URL('../', import.meta.url))
  const result = checkClient(root, { forceSync })
  console.log(`[check-client] OK (${result.modules} modules, ${result.lines} lines, tokens & static checks passed)`)
  const slotScript = resolve(root, 'scripts/worktree-slots.mjs')
  if (existsSync(slotScript)) {
    try {
      const slotOutput = execFileSync(process.execPath, [slotScript, 'status', '--path', root], { encoding: 'utf8' }).trim()
      if (slotOutput) console.log(slotOutput)
    } catch {
      // ignore slot reporting error in non-git environments
    }
  }
}
