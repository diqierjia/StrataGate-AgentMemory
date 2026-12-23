import { performance } from 'node:perf_hooks'
import { readFile } from 'node:fs/promises'
import { StrataGate, memoryTopicEventFingerprint, MEMORY_TOPIC_PROJECTOR_VERSION } from '../packages/core/dist/index.js'
import { SqliteStorage } from '../packages/core/dist/sqlite.js'

const values = { events: 13718, blocks: 5812, 'messages-per-block': 5, topics: 110, vectors: 8185 }
let json = false
for (let i = 2; i < process.argv.length; i++) {
  const flag = process.argv[i]
  if (flag === '--json') { json = true; continue }
  const key = flag?.startsWith('--') ? flag.slice(2) : ''
  if (!(key in values) || !/^\d+$/.test(process.argv[i + 1] ?? '')) throw new Error(`Invalid argument: ${flag}`)
  values[key] = Number(process.argv[++i])
  if (!Number.isSafeInteger(values[key]) || values[key] < 1) throw new Error(`Invalid value for ${flag}`)
}
const storage = new SqliteStorage({ filename: ':memory:' })
const seed = StrataGate.inMemory({ blockTurnSize: 1 })
const ns = 'benchmark'
let memory
try {
  await seed.appendTurn({ user: 'source conversation about memory performance', assistant: 'recorded' }, { deferDerivation: true })
  const initial = seed.exportSnapshot()
  const template = initial.blocks[0]
  const created = await seed.addEvent({ title: 'memory performance', summary: 'A measured memory event', sourceBlockId: template.id, sourceMessageIds: [template.l5Raw[0].id] })
  const snapshot = seed.exportSnapshot()
  snapshot.blocks = Array.from({ length: values.blocks }, (_, i) => ({ ...template, id: `b${i}`, sequence: i + 1, startTurn: i + 1, endTurn: i + 1,
    processingStatus: i >= values.blocks - 3 ? 'pending' : 'ready', shouldExtract: i >= values.blocks - 3, l0Title: 'memory', l0Tags: [], l1Summary: 'memory summary', l2Keypoints: [],
    l5Raw: Array.from({ length: values['messages-per-block'] }, (_, j) => ({ ...template.l5Raw[j % template.l5Raw.length], id: `m${i}-${j}` })) }))
  snapshot.events = Array.from({ length: values.events }, (_, i) => ({ ...created, id: `e${i}`, title: `memory performance ${i}`, sourceBlockId: `b${i % values.blocks}`, sourceMessageIds: [`m${i % values.blocks}-0`] }))
  snapshot.currentTurn = values.blocks
  snapshot.blockTurnSize = 4
  snapshot.summaryJobs = []
  snapshot.extractionJobs = []
  snapshot.elementProjectionJobs = []
  snapshot.graphProjectionJobs = []
  const now = new Date().toISOString()
  snapshot.graphEnabled = true
  snapshot.graphNodes = Array.from({ length: Math.min(values.topics, values.events) }, (_, i) => ({ id: `n${i}`, name: `memory node ${i}`, type: 'concept', aliases: [], currentState: 'active', facts: [], status: 'active', confidence: 1, sourceEventIds: [`e${i}`], createdAt: now, updatedAt: now }))
  snapshot.graphEdges = snapshot.graphNodes.slice(1).map((node, i) => ({ id: `edge${i}`, fromNodeId: snapshot.graphNodes[i].id, toNodeId: node.id, relation: 'related', status: 'active', confidence: 1, sourceEventIds: [`e${i}`], createdAt: now, updatedAt: now }))
  const versions = Object.fromEntries(snapshot.events.map(e => [e.id, memoryTopicEventFingerprint(e)]))
  snapshot.memoryTopicState.topics = Array.from({ length: Math.min(values.topics, values.events) }, (_, i) => ({ id: `t${i}`, title: `topic ${i}`, description: 'benchmark topic', sourceEventIds: [`e${i}`], sourceVersions: { [`e${i}`]: versions[`e${i}`] }, dependencyVersions: { [`e${i}`]: versions[`e${i}`] }, projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION, invalidated: false, overview: [], createdAt: now, updatedAt: now }))
  snapshot.memoryTopicState.projectedVersions = versions
  await storage.save(ns, snapshot, 0)
  const db = storage.database
  db.exec('BEGIN')
  try { for (let i = 0; i < Math.min(values.vectors, values.events); i++) storage.setEventVector(ns, `e${i}`, 'benchmark', 4, new Float32Array([1, 0.2, 0.3, 0.4])); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
  const results = {}
  async function measure(name, fn) { const start = performance.now(), cpu = process.cpuUsage(); const value = await fn(); const usage = process.cpuUsage(cpu); results[name] = { wall_ms: +(performance.now() - start).toFixed(2), cpu_ms: +((usage.user + usage.system) / 1000).toFixed(2) }; return value }
  let saves = 0, commits = 0
  for (const [name, count] of [['saveChanges', () => saves++], ['commitRecords', () => commits++]]) { const method = storage[name].bind(storage); storage[name] = (...args) => { count(); return method(...args) } }
  memory = await measure('openWithStorage_lazy', () => StrataGate.openWithStorage({ storage, namespace: ns,
    extractor: async () => ({ shouldExtract: false, reason: 'benchmark', events: [] }) }))
  saves = 0; commits = 0
  for (let i = 0; i < 3; i++) await measure(`extract_${i + 1}`, () => memory.extractEligibleBlock())
  results.extract_counts = { saveChanges: saves, commitRecords: commits, background_work_dirty: db.prepare('SELECT count(*) AS n FROM background_work_dirty WHERE namespace = ?').get(ns).n }
  await measure('appendTurn', () => memory.appendTurn({ user: 'next user turn', assistant: 'next answer' }, { deferDerivation: true }))
  await measure('searchEvents_BM25', () => memory.searchEvents('performance', { limit: 8, trackRetrieval: false }))
  await measure('searchGraphNodes', () => memory.searchGraphNodes('memory', 8))
  await measure('hasNamespaceMemory', () => storage.hasNamespaceMemory(ns))
  await measure('readTopicStateMeta', () => storage.readTopicStateMeta(ns))
  await measure('updateSpaceSettings', () => storage.updateSpaceSettings(ns, { blockTurnSize: 2 }))
  const queries = JSON.parse(await readFile(new URL('./scalability-queries.json', import.meta.url), 'utf8'))
  const failures = []
  for (const query of queries) {
    const details = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args).map(row => row.detail)
    if (details.some(detail => /\bSCAN\b|USE TEMP B-TREE/i.test(detail))) failures.push({ name: query.name, details })
  }
  results.query_plan = { audited: queries.length, failures }
  const report = { profile: values, results }
  if (json) console.log(JSON.stringify(report))
  else { console.log('Large DB profile:', values); console.table(results); }
  if (failures.length) process.exitCode = 1
} finally { if (memory) await memory.close(); await seed.close(); storage.close() }
