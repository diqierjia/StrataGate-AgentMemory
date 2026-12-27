import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { DreamingDiaryLetter, DreamingReport } from '@diqier/stratagate'
import { dailyDate } from './daily-notes.js'
import { containsCredentials } from './diagnostics.js'

export interface ArchivedLetter extends DreamingDiaryLetter {
  reports: DreamingReport[]
  source?: 'briefing' | 'legacy'
}

export function buildDreamingBriefingLetter(date: string, reports: readonly DreamingReport[]): ArchivedLetter {
  const paragraphs = [...new Set(reports.map(report => report.changes.summary?.trim()).filter((value): value is string => Boolean(value) && !containsCredentials(value!)).map(value => value.slice(0, 650)))].slice(0, 4)
  if (!paragraphs.length) {
    const totals = reports.reduce((acc, report) => {
      acc.edited += report.changes.editedEvents || 0
      acc.deleted += report.changes.deletedEvents || 0
      acc.experiences += report.changes.experiences || 0
      acc.directory ||= report.changes.items?.some(item => item.kind === 'directory-md') ?? false
      acc.daily ||= report.changes.items?.some(item => item.kind === 'daily-note') ?? false
      return acc
    }, { edited: 0, deleted: 0, experiences: 0, directory: false, daily: false })
    const parts = [totals.edited && `修改 ${totals.edited} 条事件`, totals.deleted && `删除 ${totals.deleted} 条事件`, totals.experiences && `提炼 ${totals.experiences} 条经验`, totals.directory && '更新长期记忆地图', totals.daily && '更新日记'].filter(Boolean)
    paragraphs.push(parts.length ? `当日整理共${parts.join('、')}。` : '当日记忆整理已完成，当前记忆库保持整洁。')
  }
  const latestFinishedAt = reports.reduce((latest, report) => Math.max(latest, report.finishedAt), -Infinity)
  return { date, title: '记忆整理简报', signature: 'StrataGate · Dreaming', profileStyled: false, source: 'briefing', createdAt: new Date(latestFinishedAt).toISOString(), paragraphs, reports: [...reports] }
}

export class DailyLetters {
  private readonly database?: DatabaseSync
  constructor(filename: string) {
    if (filename !== ':memory:' && existsSync(filename)) this.database = new DatabaseSync(filename, { readOnly: true, timeout: 5000 })
  }
  close(): void { this.database?.close() }
  private hasTable(name: string): boolean { return Boolean(this.database?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)) }
  private reports(namespace: string): DreamingReport[] {
    if (!this.database || !this.hasTable('dreaming_reports')) return []
    const rows = this.database.prepare('SELECT run_id, finished_at, changes_json FROM dreaming_reports WHERE namespace = ? ORDER BY finished_at DESC').all(namespace) as unknown as Array<{ run_id: string; finished_at: number; changes_json: string }>
    return rows.map(row => ({ id: row.run_id, finishedAt: row.finished_at, changes: JSON.parse(row.changes_json) }))
  }
  dates(namespace: string, timeZone = 'Asia/Shanghai'): string[] {
    const dates = this.reports(namespace).map(report => dailyDate(new Date(report.finishedAt), timeZone))
    if (this.database && this.hasTable('stratagate_dsh_letters')) {
      const rows = this.database.prepare('SELECT date FROM stratagate_dsh_letters WHERE namespace = ? AND letter_json IS NOT NULL').all(namespace) as unknown as Array<{ date: string }>
      dates.push(...rows.map(row => row.date))
    }
    return [...new Set(dates)].sort().reverse()
  }
  read(namespace: string, date: string, timeZone = 'Asia/Shanghai'): ArchivedLetter | null {
    let legacy: ArchivedLetter | undefined
    if (this.database && this.hasTable('stratagate_dsh_letters')) {
      const row = this.database.prepare('SELECT letter_json FROM stratagate_dsh_letters WHERE namespace = ? AND date = ?').get(namespace, date) as { letter_json: string | null } | undefined
      if (row?.letter_json) legacy = JSON.parse(row.letter_json) as ArchivedLetter
    }
    const reports = [...new Map([...(legacy?.reports ?? []), ...this.reports(namespace).filter(report => dailyDate(new Date(report.finishedAt), timeZone) === date)].map(report => [report.id, report])).values()].sort((a, b) => b.finishedAt - a.finishedAt)
    if (legacy?.paragraphs?.length && !(legacy.paragraphs.length === 1 && legacy.paragraphs[0] === '今天的记忆整理已完成。')) return { ...legacy, source: 'legacy', reports }
    return reports.length ? buildDreamingBriefingLetter(date, reports) : null
  }
}
