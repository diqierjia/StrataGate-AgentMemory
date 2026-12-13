import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildReleaseNotes, findPreviousTag, parseArgs } from '../scripts/build-release-notes.mjs'

const changelog = `# 日志

## [0.4.10] - 2026-12-01

- 十的更新

## 0.4.9

- 九的更新

## 0.4.8

- 八的更新
`
const input = { changelog, version: '0.4.10', tag: 'stratagate-dsh-v0.4.10', repo: 'owner/name' }

test('extracts one version and formats the comparison link', () => {
  assert.equal(buildReleaseNotes({ ...input, prevTag: 'stratagate-dsh-v0.4.9' }), '## 更新内容\n\n- 十的更新\n\n完整变更对比（Full Changelog）：https://github.com/owner/name/compare/stratagate-dsh-v0.4.9...stratagate-dsh-v0.4.10\n')
})
test('merges skipped versions in descending order', () => {
  assert.match(buildReleaseNotes({ ...input, prevTag: 'stratagate-dsh-v0.4.8' }), /### 0\.4\.10\n\n- 十的更新\n\n### 0\.4\.9\n\n- 九的更新/)
})
test('first release includes all earlier sections without a comparison', () => {
  const notes = buildReleaseNotes({ ...input, prevTag: '' })
  assert.match(notes, /### 0\.4\.8\n\n- 八的更新/)
  assert.doesNotMatch(notes, /Full Changelog/)
  assert.equal(parseArgs(['--version','0.4.10','--tag','v','--repo','a/b','--output','x','--prev-tag',''])['prev-tag'], '')
})
test('missing version range falls back without throwing', () => {
  assert.match(buildReleaseNotes({ ...input, changelog: '# empty' }), /未找到此版本区间/)
})
test('selects the closest numeric version and ignores prerelease and future tags', () => {
  assert.equal(findPreviousTag(['stratagate-dsh-v0.4.9','stratagate-dsh-v0.4.10','stratagate-dsh-v0.4.11-rc.1','stratagate-dsh-v0.4.12'], '0.4.11'), 'stratagate-dsh-v0.4.10')
  assert.equal(findPreviousTag(['stratagate-dsh-v0.4.12'], '0.4.11'), undefined)
})
test('does not include a following non-version section', () => {
  assert.doesNotMatch(buildReleaseNotes({ ...input, prevTag: 'stratagate-dsh-v0.4.9', changelog: '## 0.4.10\n- 更新\n## Unreleased\n- 未来' }), /未来/)
})
