import { renderContextSections, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import { hostSupportsContextInterpolateFalse, hostSupportsSectionInterpolateFalse, protectPromptLiterals } from '../src/prompt-context-literal.js'

describe('literal prompt entries', () => {
  it('sets native interpolate: false without adding variables when the host supports it (>= 0.2.2)', () => {
    const variables: Record<string, string | undefined> = { existing_var: 'HOST_VAL' }
    const entries = [
      { name: 'stratagate:persistent-profile', text: 'plain profile' },
      { name: 'stratagate:memory-directory', text: '{{foo}}' },
      { name: 'stratagate:auto-memory', text: '{{existing_var}}' },
      { name: 'stratagate:daily-notes', text: "docker inspect -f '{{range .Mounts}}{{.Source}}{{end}}'" },
    ]
    const result = protectPromptLiterals(entries, variables, true)
    expect(result.variables).toBeUndefined()
    expect(variables).toEqual({ existing_var: 'HOST_VAL' })
    expect(result.entries).toEqual(entries.map(entry => ({ ...entry, interpolate: false })))
  })

  it.each([
    '{{range .Mounts}}', '{{json .Config}}', '{{foo}}', '{{existing_var}}',
    '{{{foo}}}', '{{{{foo}}}}', '{{a\nb}}', 'echo {{', 'echo {{ later }}',
  ])('falls back to a single literal variable for %s on hosts without context interpolate: false', (text) => {
    const original: Record<string, string | undefined> = { existing_var: 'HOST_VAL', unset_var: undefined }
    const result = protectPromptLiterals([{ name: 'stratagate:daily-notes', text, interpolate: false }], original, false)
    expect(result.entries[0]).toEqual({ name: 'stratagate:daily-notes', text: '{{stratagate_literal_context_0}}' })
    expect(result.variables?.stratagate_literal_context_0).toBe(text)
    expect(original).toEqual({ existing_var: 'HOST_VAL', unset_var: undefined })
    expect(result.entries[0]).not.toHaveProperty('interpolate')
    const assembly = { sections: [], contexts: result.entries, tools: [], variables: result.variables ?? original }
    expect(renderContextSections(assembly)).toEqual([{ name: 'stratagate:daily-notes', text }])
    expect(renderContextSnapshot(assembly)).toContain(text)
  })

  it('allocates distinct fallback names without touching other entries or host variables', () => {
    const variables: Record<string, string | undefined> = { stratagate_literal_context_0: 'reserved', existing_var: 'HOST_VAL' }
    const entries = ['persistent-profile', 'memory-directory', 'auto-memory', 'daily-notes']
      .map(name => ({ name: `stratagate:${name}`, text: '{{existing_var}}' }))
    const result = protectPromptLiterals(entries, variables, false)
    expect(result.variables).not.toBe(variables)
    expect(variables).toEqual({ stratagate_literal_context_0: 'reserved', existing_var: 'HOST_VAL' })
    expect(result.entries.map(entry => entry.text)).toEqual([1, 2, 3, 4].map(i => `{{stratagate_literal_context_${i}}}`))
    for (let i = 1; i <= 4; i++) expect(result.variables?.[`stratagate_literal_context_${i}`]).toBe('{{existing_var}}')
    expect(entries.every(entry => entry.text === '{{existing_var}}')).toBe(true)
    const other = { name: 'other:plugin', text: 'host={{existing_var}}' }
    const assembly = { sections: [], contexts: [other, ...result.entries], tools: [], variables: result.variables! }
    const rendered = renderContextSections(assembly)
    expect(rendered[0]).toEqual({ name: 'other:plugin', text: 'host=HOST_VAL' })
    expect(rendered.slice(1).every(entry => entry.text === '{{existing_var}}')).toBe(true)
  })

  it('keeps fallback variables distinct across section and context protection', () => {
    const variables = { stratagate_literal_context_0: 'host' }
    const sections = protectPromptLiterals([{ name: 'profile', text: '{{profile}}' }], variables, false)
    const contexts = protectPromptLiterals([{ name: 'auto', text: '{{auto}}' }], sections.variables ?? variables, false)
    expect(sections.entries[0]!.text).toBe('{{stratagate_literal_context_1}}')
    expect(contexts.entries[0]!.text).toBe('{{stratagate_literal_context_2}}')
    expect(contexts.variables).toMatchObject({ stratagate_literal_context_0: 'host', stratagate_literal_context_1: '{{profile}}', stratagate_literal_context_2: '{{auto}}' })
  })

  it('leaves plain entries and assemblies without variables unchanged in fallback mode', () => {
    const plain = [{ name: 'stratagate:daily-notes', text: 'plain' }]
    expect(protectPromptLiterals(plain, {}, false)).toEqual({ entries: plain })
    const literal = [{ name: 'stratagate:daily-notes', text: '{{foo}}' }]
    expect(protectPromptLiterals(literal, undefined, false)).toEqual({ entries: literal })
    expect(protectPromptLiterals(literal, null, false)).toEqual({ entries: literal })
  })

  it('probes the loaded DSH system-prompt host capabilities cleanly', () => {
    expect(typeof hostSupportsContextInterpolateFalse()).toBe('boolean')
    expect(typeof hostSupportsSectionInterpolateFalse()).toBe('boolean')
  })
})
