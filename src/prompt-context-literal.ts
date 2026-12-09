import { renderContextSections, renderPrompt } from '@deepseek-ai/dsh-system-prompt'

type LiteralPromptEntry = { name: string; text: string; interpolate?: boolean }

let contextInterpolateFalseSupported: boolean | undefined
let sectionInterpolateFalseSupported: boolean | undefined

/** Probe once whether the loaded DSH host honors `context.interpolate === false` (>= 0.2.2). */
export function hostSupportsContextInterpolateFalse(): boolean {
  if (contextInterpolateFalseSupported !== undefined) return contextInterpolateFalseSupported
  try {
    const rendered = renderContextSections({
      sections: [],
      contexts: [{ name: 'stratagate:probe', text: '{{probe .literal}}', interpolate: false } as never],
      tools: [],
      variables: {},
    })
    contextInterpolateFalseSupported = rendered.length === 1 && rendered[0]?.text === '{{probe .literal}}'
  } catch {
    contextInterpolateFalseSupported = false
  }
  return contextInterpolateFalseSupported
}

/** Probe once whether the loaded DSH host honors `section.interpolate === false` (>= 0.1.7). */
export function hostSupportsSectionInterpolateFalse(): boolean {
  if (sectionInterpolateFalseSupported !== undefined) return sectionInterpolateFalseSupported
  try {
    sectionInterpolateFalseSupported = renderPrompt({
      sections: [{ name: 'stratagate:probe', text: '{{probe .literal}}', interpolate: false }],
      contexts: [],
      tools: [],
      variables: {},
    }) === '{{probe .literal}}'
  } catch {
    sectionInterpolateFalseSupported = false
  }
  return sectionInterpolateFalseSupported
}

/**
 * Protect only the entries supplied by the caller, leaving existing host entries untouched.
 * Uses native `interpolate: false` on DSH hosts that support it, and falls back to
 * single-pass variable indirection on older hosts so literal `{{...}}` never crashes assembly.
 */
export function protectPromptLiterals<
  T extends LiteralPromptEntry,
  V extends Record<string, string | undefined>,
>(
  entries: T[],
  variables: V | null | undefined,
  supportsInterpolateFalse = hostSupportsContextInterpolateFalse(),
): { entries: T[]; variables?: V } {
  if (supportsInterpolateFalse) {
    return { entries: entries.map((entry) => ({ ...entry, interpolate: false } as T)) }
  }
  if (variables === null || typeof variables !== 'object') return { entries }
  let copy: V | undefined
  let index = 0
  const protectedEntries = entries.map((entry) => {
    if (!entry.text.includes('{{')) return entry
    copy ??= { ...variables }
    let name: string
    do { name = `stratagate_literal_context_${index++}` } while (Object.hasOwn(copy, name))
    ;(copy as Record<string, string | undefined>)[name] = entry.text
    const { interpolate: _ignored, ...rest } = entry
    return { ...rest, text: `{{${name}}}` } as T
  })
  return copy ? { entries: protectedEntries, variables: copy } : { entries }
}
