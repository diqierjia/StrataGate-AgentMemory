import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const tagPrefix = 'stratagate-dsh-v'
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function compareVersions(a, b) {
  const parse = value => {
    if (!versionPattern.test(value)) throw new Error(`Invalid release version: ${value}`)
    return value.split('.').map(BigInt)
  }
  const left = parse(a), right = parse(b)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  }
  return 0
}

export function findPreviousTag(tags, version) {
  compareVersions(version, version)
  return tags.filter(tag => tag.startsWith(tagPrefix) && versionPattern.test(tag.slice(tagPrefix.length)) && compareVersions(tag.slice(tagPrefix.length), version) < 0)
    .sort((a, b) => compareVersions(b.slice(tagPrefix.length), a.slice(tagPrefix.length)))[0]
}

export function buildReleaseNotes({ changelog, version, tag, repo, prevTag }) {
  compareVersions(version, version)
  const previousVersion = prevTag ? prevTag.replace(new RegExp(`^${tagPrefix}`), '') : undefined
  if (previousVersion && compareVersions(previousVersion, version) >= 0) throw new Error('Previous tag must be older than the release version')
  const sections = []
  const heading = /^##\s+(?:\[(\d+\.\d+\.\d+)\]|(\d+\.\d+\.\d+))(?=\s|$)/gm
  const matches = [...changelog.matchAll(heading)]
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i], sectionVersion = match[1] || match[2]
    const start = changelog.indexOf('\n', match.index)
    const rest = start < 0 ? '' : changelog.slice(start + 1)
    const nextHeading = /^##\s+/m.exec(rest)
    const body = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim()
    if (compareVersions(sectionVersion, version) <= 0 && (!previousVersion || compareVersions(sectionVersion, previousVersion) > 0)) sections.push({ version: sectionVersion, body })
  }
  sections.sort((a, b) => compareVersions(b.version, a.version))
  const contents = sections.length === 0 ? '未找到此版本区间的更新记录，请查阅 CHANGELOG.md。'
    : sections.length === 1 ? sections[0].body || '此版本暂无更新记录。'
      : sections.map(section => `### ${section.version}\n\n${section.body || '此版本暂无更新记录。'}`).join('\n\n')
  const compare = prevTag && repo ? `\n\n完整变更对比（Full Changelog）：https://github.com/${repo}/compare/${prevTag}...${tag}` : ''
  return `## 更新内容\n\n${contents}${compare}\n`
}

export function parseArgs(args) {
  const values = {}
  const allowed = new Set(['version', 'tag', 'repo', 'output', 'prev-tag', 'changelog'])
  for (let i = 0; i < args.length; i++) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : ''
    if (!allowed.has(key) || i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`Invalid argument: ${args[i]}`)
    values[key] = args[++i]
  }
  for (const key of ['version', 'tag', 'repo', 'output']) if (!values[key]) throw new Error(`Missing --${key}`)
  return values
}

export function main(args = process.argv.slice(2)) {
  const options = parseArgs(args)
  let prevTag = options['prev-tag']
  if (prevTag === undefined) {
    const tags = execFileSync('git', ['tag', '--list', `${tagPrefix}*`], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
    prevTag = findPreviousTag(tags, options.version)
  }
  const notes = buildReleaseNotes({ changelog: readFileSync(options.changelog || 'CHANGELOG.md', 'utf8'), version: options.version, tag: options.tag, repo: options.repo, prevTag })
  writeFileSync(options.output, notes, 'utf8')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
