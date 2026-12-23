import type { AdminReadModel, RawMessage } from '@diqier/stratagate'
import type { StrataGateRuntime } from '../runtime.js'

export interface WebResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body: string): void
}

export interface WebRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  /** Parsed JSON body supplied by the host web server (or a JSON string). */
  body?: unknown
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>
}

export interface WebServerLike {
  register(route: {
    readonly kind: 'prefix'
    readonly path: string
    readonly handler: (req: WebRequest, res: WebResponse) => Promise<void>
  }): () => void
}

export class AdminHttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message)
  }
}

export function sendJson(res: WebResponse, status: number, body: unknown, preserveProfileText = false): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(preserveProfileText ? body : redactValue(body)))
}

export function requestHeader(req: WebRequest, name: string): string {
  const headers = req.headers ?? {}
  const key = Object.keys(headers).find((candidate) => candidate.toLocaleLowerCase() === name.toLocaleLowerCase())
  const value = key ? headers[key] : undefined
  return Array.isArray(value) ? value.join(', ') : value ?? ''
}

export function numeric(value: string | null, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, Math.floor(parsed))) : fallback
}

export function redact(text: string): string {
  return text
    .replace(/\b(?:sk|gh[opasu]|github_pat)_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}={0,2}\b/gi, '$1[REDACTED]')
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]')
}

export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]))
  }
  return value
}

export function redactedMessage(message: RawMessage, blockId: string | null): RawMessage & { blockId: string | null } {
  const { toolCalls, ...base } = message
  const common = { ...base, content: redact(message.content), blockId }
  return toolCalls
    ? { ...common, toolCalls: redactValue(toolCalls) as NonNullable<RawMessage['toolCalls']> }
    : common
}

export function sourceMessages(snapshot: AdminReadModel, ids?: ReadonlySet<string>): Array<RawMessage & { blockId: string | null }> {
  const output: Array<RawMessage & { blockId: string | null }> = []
  for (const block of snapshot.blocks) {
    for (const message of block.l5Raw) {
      if (!ids || ids.has(message.id)) {
        output.push(redactedMessage(message, block.id))
      }
    }
  }
  for (const message of snapshot.openTail) {
    if (!ids || ids.has(message.id)) {
      output.push(redactedMessage(message, null))
    }
  }
  return output
}

export async function requiredSnapshot(runtime: StrataGateRuntime, namespace: string): Promise<AdminReadModel> {
  const snapshot = await (runtime.adminReadModel ? runtime.adminReadModel(namespace) : runtime.adminSnapshot(namespace))
  if (!snapshot) throw new AdminHttpError(404, `Unknown StrataGate namespace: ${namespace}`)
  return snapshot
}

export function hasRequestBody(req: WebRequest): boolean {
  return req.body !== undefined || typeof req[Symbol.asyncIterator] === 'function'
}

export interface JsonBodyOptions {
  limit?: number
  tooLargeMessage: string
  invalidJsonMessage: string
  invalidObjectMessage: string
  allowEmptyString?: boolean
  fallbackToEmptyObject?: boolean
}

export async function readJsonBody(req: WebRequest, options: JsonBodyOptions): Promise<Record<string, unknown>> {
  const limit = options.limit ?? 16 * 1024
  let suppliedBody = req.body
  if (suppliedBody === undefined && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += value.length
      if (size > limit) throw new AdminHttpError(413, options.tooLargeMessage)
      chunks.push(value)
    }
    suppliedBody = Buffer.concat(chunks).toString('utf8')
  }
  let body: unknown = suppliedBody
  if (typeof body === 'string') {
    if (options.allowEmptyString && !body.trim()) return {}
    try {
      body = JSON.parse(body)
    } catch {
      throw new AdminHttpError(400, options.invalidJsonMessage)
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    if (options.fallbackToEmptyObject) return {}
    throw new AdminHttpError(400, options.invalidObjectMessage)
  }
  return body as Record<string, unknown>
}

export function jsonBody(req: WebRequest, label: string, limit = 16 * 1024): Promise<Record<string, unknown>> {
  return readJsonBody(req, {
    limit,
    tooLargeMessage: `${label} exceeds ${limit} bytes`,
    invalidJsonMessage: `${label} must be valid JSON`,
    invalidObjectMessage: `${label} must be a JSON object`,
    allowEmptyString: true,
  })
}
