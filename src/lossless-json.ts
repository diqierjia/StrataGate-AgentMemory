/** Produce JSON-safe tool results without silently turning special numbers into null. */
export function toLosslessJson(value: unknown): unknown {
  const ancestors = new WeakSet<object>()
  const visit = (item: unknown): unknown => {
    if (item === undefined) return null
    if (typeof item === 'number') {
      if (Object.is(item, -0)) return '-0'
      if (!Number.isFinite(item)) return String(item)
      return item
    }
    if (typeof item === 'bigint') return item.toString()
    if (typeof item === 'symbol' || typeof item === 'function') return String(item)
    if (item === null || typeof item !== 'object') return item
    if (ancestors.has(item)) return '[Circular]'
    ancestors.add(item)
    try {
      if (item instanceof Date) return Number.isNaN(item.getTime()) ? 'Invalid Date' : item.toISOString()
      if (Array.isArray(item)) return Array.from(item, visit)
      if (item instanceof Map) return { type: 'Map', entries: [...item].map(([key, value]) => [visit(key), visit(value)]) }
      if (item instanceof Set) return { type: 'Set', values: [...item].map(visit) }
      if (item instanceof Error) return { name: item.name, message: item.message, ...(item.stack ? { stack: item.stack } : {}) }
      const output: Record<string, unknown> = Object.create(null)
      for (const [key, child] of Object.entries(item)) if (child !== undefined) output[key] = visit(child)
      return output
    } finally { ancestors.delete(item) }
  }
  try { return visit(value) } catch { return '[Unserializable tool result]' }
}
