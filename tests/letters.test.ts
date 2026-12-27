import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DailyLetters, buildDreamingBriefingLetter } from '../src/letters.js'
import { StrataGate, type DreamingReport } from '@diqier/stratagate'

const report = (id: string, summary?: string): DreamingReport => ({ id, finishedAt: Date.parse('2026-12-27T01:00:00Z'), changes: { editedEvents: 2, deletedEvents: 0, experiences: 4, items: [{ kind: 'directory-md', id: 'directory', label: '地图' }], ...(summary ? { summary } : {}) } })

describe('read-only Dreaming briefings', () => {
  it('deduplicates summaries, excludes credentials, and derives a fallback', () => {
    expect(buildDreamingBriefingLetter('2026-12-27', [report('a', '整理完成'), report('b', '整理完成'), report('c', 'password=secret')])).toMatchObject({ source: 'briefing', paragraphs: ['整理完成'], profileStyled: false })
    expect(buildDreamingBriefingLetter('2026-12-27', [report('d')]).paragraphs[0]).toContain('修改 2 条事件')
  })
  it('persists a summary in file and in-memory stores without creating letter tables', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'letters-reports-'))
    const path = join(dir, 'new.sqlite')
    const file = await StrataGate.open({ database: path, namespace: 'n' })
    const memory = StrataGate.inMemory()
    try {
      for (const store of [file, memory]) {
        const run = await store.dreaming({ kind: 'start', owner: 'owner', discovery: { versions: {}, units: [{ topicId: '', eventIds: [] }] } })
        await store.dreaming({ kind: 'finish-unit', id: run.id, owner: run.owner, epoch: run.epoch, summary: '  完成整理  ' })
        expect(store.listDreamingReports()).toMatchObject([{ id: run.id, changes: { summary: '完成整理' } }])
        const directoryRun = await store.dreaming({ kind: 'start', owner: 'owner', discovery: { versions: {}, units: [{ topicId: '', eventIds: [] }] } })
        const claim = { id: directoryRun.id, owner: directoryRun.owner, epoch: directoryRun.epoch }
        await store.dreaming({ kind: 'checkpoint', ...claim, trace: { tool: 'dreaming_write', args: { target: 'directory', kind: 'write' }, result: { saved: true } }, estimatedTokens: 0 })
        await store.dreaming({ kind: 'finish-unit', ...claim })
        expect(store.listDreamingReports()).toEqual(expect.arrayContaining([expect.objectContaining({ id: directoryRun.id, changes: expect.objectContaining({ items: [expect.objectContaining({ kind: 'directory-md' })] }) })]))
      }
      const db = new DatabaseSync(path, { readOnly: true })
      try { expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('dreaming_letter_jobs', 'stratagate_dsh_letters')").all()).toEqual([]) }
      finally { db.close() }
    } finally { await file.close(); await memory.close(); rmSync(dir, { recursive: true, force: true }) }
  })
  it('reads pending legacy letters and merges reports without creating or writing tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'letters-readonly-'))
    const path = join(dir, 'db.sqlite')
    const db = new DatabaseSync(path)
    try {
      db.exec('CREATE TABLE stratagate_dsh_letters (namespace TEXT, date TEXT, status TEXT, finished INTEGER, letter_json TEXT); CREATE TABLE dreaming_reports (namespace TEXT, run_id TEXT, finished_at INTEGER, changes_json TEXT)')
      const existing = { date: '2026-12-27', title: '旧来信', paragraphs: ['历史正文'], signature: '旧署名', createdAt: '2026-12-27T00:00:00Z', profileStyled: true, reports: [] }
      db.prepare('INSERT INTO stratagate_dsh_letters VALUES (?, ?, ?, ?, ?)').run('n', existing.date, 'pending', 1, JSON.stringify(existing))
      const saved = report('run', '整理完成')
      db.prepare('INSERT INTO dreaming_reports VALUES (?, ?, ?, ?)').run('n', saved.id, saved.finishedAt, JSON.stringify(saved.changes))
      const archive = new DailyLetters(path)
      try {
        expect(archive.dates('n')).toEqual(['2026-12-27'])
        expect(archive.read('n', '2026-12-27')).toMatchObject({ source: 'legacy', title: '旧来信', paragraphs: ['历史正文'], reports: [{ id: 'run' }] })
        expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'dreaming_letter_jobs'").get()).toBeUndefined()
        expect(db.prepare('SELECT letter_json FROM stratagate_dsh_letters').get()).toMatchObject({ letter_json: JSON.stringify(existing) })
      } finally { archive.close() }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
