import type { ResolvedConfig } from './config.js'

export type EmbeddingFailureKind = 'unconfigured' | 'http' | 'invalid-payload' | 'timeout' | 'network'

export interface EmbeddingFailure {
  kind: EmbeddingFailureKind
  status?: number
  message: string
}

export type EmbeddingApiResult =
  | { ok: true; vectors: number[][] }
  | { ok: false; error: EmbeddingFailure }

export interface AdaptiveEmbeddingResult {
  vectors: Array<number[] | null>
  writtenCount: number
  error?: EmbeddingFailure
  reducedBatchLimit?: { from: number; to: number }
}

/**
 * Host-side bridge for the optional embedding API (semantic Event recall).
 *
 * All HTTP network calls live in the host layer — the core package never makes
 * network calls and never computes embeddings; it only receives a precomputed
 * ranking lane. This mirrors the existing DshModelBridge split.
 *
 * Everything is opt-in: when embeddingUrl / embeddingKey / embeddingModel are
 * not all configured, embeddingReady is false, every method returns null/empty,
 * and retrieval degrades to exactly the lexical behavior that shipped before.
 */
export class EmbeddingBridge {
  private readonly queryVectorCache = new Map<string, number[]>()
  private readonly queryVectorCacheOrder: string[] = []
  private readonly learnedBatchLimits = new Map<string, number>()
  private static readonly QUERY_CACHE_LIMIT = 32
  static readonly DEFAULT_BATCH_LIMIT = 20
  static readonly MAX_BATCH_LIMIT = 256

  constructor(private readonly config: ResolvedConfig) {}

  /** True when embedding is configured (URL + key + model all present). */
  get embeddingReady(): boolean {
    return Boolean(this.config.embeddingUrl?.trim() && this.config.embeddingKey?.trim() && this.config.embeddingModel?.trim())
  }

  /**
   * Compute the embedding vector for a query string. Repeated queries hit an
   * in-memory LRU cache, so a session that keeps asking in the same shape pays
   * for one call, not one per turn. Returns null when embedding is not
   * configured, the query is blank, or the call fails.
   */
  /**
   * Cache identity: the endpoint and model the vector was computed with. Two
   * different models (or the same model behind a different endpoint) produce
   * incompatible vectors, so the query text alone is not a usable cache key —
   * switching models would otherwise keep serving the previous model's vector.
   */
  private cacheIdentity(): string {
    return `${this.config.embeddingUrl?.trim() ?? ''}|${this.config.embeddingModel?.trim() ?? ''}`
  }

  /** Drop every cached query vector and learned batch limit (called when embedding settings change). */
  invalidateQueryCache(): void {
    this.queryVectorCache.clear()
    this.queryVectorCacheOrder.length = 0
    this.learnedBatchLimits.clear()
  }

  /** Effective per-request batch limit for the active endpoint/model. */
  get effectiveBatchLimit(): number {
    const configured = this.config.embeddingBatchSize !== undefined && Number.isSafeInteger(this.config.embeddingBatchSize)
      ? Math.min(EmbeddingBridge.MAX_BATCH_LIMIT, Math.max(1, this.config.embeddingBatchSize))
      : EmbeddingBridge.DEFAULT_BATCH_LIMIT
    const learned = this.learnedBatchLimits.get(this.cacheIdentity())
    return learned !== undefined ? Math.min(configured, learned) : configured
  }

  async embedQuery(query: string): Promise<number[] | null> {
    if (!this.embeddingReady || !query.trim()) return null
    const identity = this.cacheIdentity()
    const key = `${identity}\u0000${query}`
    const cached = this.queryVectorCache.get(key)
    if (cached) return cached
    try {
      const vector = await this.callEmbeddingApi([query])
      if (!vector || vector.length === 0) return null
      const first = vector[0]
      if (!first || first.length === 0) return null
      // The settings may have changed while the request was in flight: the
      // caller still gets its vector, but it must not poison the cache of the
      // new identity (a later query would then get a stale-model vector).
      if (this.cacheIdentity() !== identity) return first
      this.queryVectorCache.set(key, first)
      this.queryVectorCacheOrder.push(key)
      if (this.queryVectorCacheOrder.length > EmbeddingBridge.QUERY_CACHE_LIMIT) {
        const evicted = this.queryVectorCacheOrder.shift()
        if (evicted !== undefined) this.queryVectorCache.delete(evicted)
      }
      return first
    } catch {
      return null
    }
  }

  /**
   * Compute embedding vectors for Event texts (write and backfill path).
   * Returns null when embedding is not configured or the call fails, so the
   * caller writes nothing and retries later.
   */
  /** True when rerank is configured (URL + key + model all present). */
  get rerankReady(): boolean {
    return Boolean(this.config.rerankUrl?.trim() && this.config.rerankKey?.trim() && this.config.rerankModel?.trim())
  }

  async embedEvents(texts: string[]): Promise<number[][] | null> {
    if (!this.embeddingReady || texts.length === 0) return null
    try {
      const result = await this.callEmbeddingApiDetailed(texts)
      return result.ok ? result.vectors : null
    } catch {
      return null
    }
  }

  /**
   * Compute embedding vectors with automatic bisection on HTTP 400/413 batch
   * limit rejections. Remembers the discovered working batch limit per
   * (endpoint, model) so subsequent sweeps never repeat rejected sizes, and
   * preserves partial successes instead of discarding already-computed vectors.
   */
  async embedEventsAdaptive(texts: readonly string[]): Promise<AdaptiveEmbeddingResult> {
    if (!this.embeddingReady || texts.length === 0) {
      return { vectors: [], writtenCount: 0 }
    }
    const identity = this.cacheIdentity()
    const initialLimit = this.effectiveBatchLimit
    const vectors: Array<number[] | null> = new Array(texts.length).fill(null)
    let writtenCount = 0
    let currentLimit = initialLimit
    let sawBatchRejection = false
    let maxSucceededSize = 0
    let firstError: EmbeddingFailure | undefined
    let aborted = false

    const embedRange = async (start: number, end: number): Promise<void> => {
      let cursor = start
      while (cursor < end && !aborted) {
        const size = Math.min(currentLimit, end - cursor)
        const slice = texts.slice(cursor, cursor + size)
        const result = await this.callEmbeddingApiDetailed(slice)
        if (result.ok) {
          for (let index = 0; index < result.vectors.length && cursor + index < end; index++) {
            const vector = result.vectors[index]
            if (vector && vector.length > 0) {
              vectors[cursor + index] = vector
              writtenCount += 1
            }
          }
          if (size > maxSucceededSize) maxSucceededSize = size
          cursor += size
          continue
        }
        const retryableBatchError = result.error.kind === 'http'
          && (result.error.status === 400 || result.error.status === 413)
        if (retryableBatchError && size > 1) {
          sawBatchRejection = true
          const nextLimit = Math.max(1, Math.floor(size / 2))
          if (nextLimit < currentLimit) currentLimit = nextLimit
          await embedRange(cursor, cursor + size)
          cursor += size
          continue
        }
        if (!firstError) firstError = result.error
        if (retryableBatchError && size === 1) {
          // If even a single item fails before anything succeeded, the endpoint
          // or model configuration itself is rejecting requests — stop probing.
          if (writtenCount === 0) {
            aborted = true
            return
          }
          // Otherwise only this specific item failed; skip it and keep going.
          cursor += 1
          continue
        }
        // Auth, rate-limit, 5xx, timeout, or network failure: stop immediately.
        aborted = true
        return
      }
    }

    await embedRange(0, texts.length)

    let reducedBatchLimit: { from: number; to: number } | undefined
    if (sawBatchRejection && maxSucceededSize > 0 && maxSucceededSize < initialLimit && this.cacheIdentity() === identity) {
      this.learnedBatchLimits.set(identity, maxSucceededSize)
      reducedBatchLimit = { from: initialLimit, to: maxSucceededSize }
    }

    return {
      vectors,
      writtenCount,
      ...(firstError ? { error: firstError } : {}),
      ...(reducedBatchLimit ? { reducedBatchLimit } : {}),
    }
  }

  /**
   * Rerank documents against a query. Returns one relevance score per document
   * in input order (higher = more relevant), or null when rerank is not
   * configured or the call fails — the caller then keeps its original order.
   *
   * Hard 5-second timeout: this runs on the passive-recall request path, so a
   * slow rerank service must never delay the conversation. On timeout the
   * request is aborted and null is returned silently.
   */
  async rerank(query: string, documents: string[]): Promise<number[] | null> {
    if (!this.rerankReady || documents.length === 0 || !query.trim()) return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      const response = await fetch(`${this.config.rerankUrl!.trim()}/rerank`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.config.rerankKey!.trim()}`,
        },
        body: JSON.stringify({
          model: this.config.rerankModel!.trim(),
          query,
          documents,
        }),
        signal: controller.signal,
      })
      if (!response.ok) return null
      const data = await response.json() as { results?: Array<{ index: number; relevance_score: number }> }
      if (!data.results || data.results.length !== documents.length) return null
      const scores = new Array<number>(documents.length).fill(0)
      for (const { index, relevance_score } of data.results) {
        if (Number.isInteger(index) && index >= 0 && index < documents.length && Number.isFinite(relevance_score)) {
          scores[index] = relevance_score
        }
      }
      return scores
    } catch {
      // Timeout (abort) or network error: fall back to the original order.
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * List available models from the rerank endpoint (/models).
   * Accepts optional {url, key} overrides for pre-save validation.
   */
  async listRerankModels(override?: { url?: string; key?: string }): Promise<string[]> {
    return listEndpointModels((override?.url ?? this.config.rerankUrl ?? '').trim(),
      (override?.key ?? this.config.rerankKey ?? '').trim())
  }

  /**
   * List available models from the embedding endpoint (/models).
   * Accepts optional {url, key} overrides so the settings UI can validate
   * credentials before saving them.
   */
  async listEmbeddingModels(override?: { url?: string; key?: string }): Promise<string[]> {
    return listEndpointModels((override?.url ?? this.config.embeddingUrl ?? '').trim(),
      (override?.key ?? this.config.embeddingKey ?? '').trim())
  }

  /** L2 norm of a numeric or typed vector. */
  static vectorNorm(vector: ArrayLike<number>): number {
    let sum = 0
    for (let i = 0; i < vector.length; i++) {
      const value = vector[i]!
      sum += value * value
    }
    return Math.sqrt(sum)
  }

  /** Cosine similarity using precomputed L2 norms (zero allocations on hot scan). */
  static cosineSimilarityWithNorm(
    a: ArrayLike<number>,
    normA: number,
    b: ArrayLike<number>,
    normB: number,
  ): number {
    if (a.length !== b.length || a.length === 0 || normA === 0 || normB === 0) return 0
    let dot = 0
    for (let i = 0; i < a.length; i++) {
      dot += a[i]! * b[i]!
    }
    return dot / (normA * normB)
  }

  /** Cosine similarity between two vectors; 0 for mismatched or empty input. */
  static cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
    if (a.length !== b.length || a.length === 0) return 0
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < a.length; i++) {
      const left = a[i]!
      const right = b[i]!
      dot += left * right
      normA += left * left
      normB += right * right
    }
    if (normA === 0 || normB === 0) return 0
    return dot / (Math.sqrt(normA) * Math.sqrt(normB))
  }

  private async callEmbeddingApi(texts: string[]): Promise<number[][] | null> {
    const result = await this.callEmbeddingApiDetailed(texts)
    return result.ok ? result.vectors : null
  }

  private async callEmbeddingApiDetailed(texts: readonly string[]): Promise<EmbeddingApiResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const response = await fetch(`${this.config.embeddingUrl!.trim()}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.config.embeddingKey!.trim()}`,
        },
        body: JSON.stringify({
          model: this.config.embeddingModel!.trim(),
          input: texts,
        }),
        signal: controller.signal,
      })
      if (!response.ok) {
        const status = typeof response.status === 'number' ? response.status : undefined
        const bodySnippet = typeof response.text === 'function'
          ? (await response.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300)
          : ''
        const statusLabel = status !== undefined ? `HTTP ${status}` : 'HTTP error'
        return {
          ok: false,
          error: {
            kind: 'http',
            ...(status !== undefined ? { status } : {}),
            message: bodySnippet ? `${statusLabel}: ${bodySnippet}` : statusLabel,
          },
        }
      }
      const data = await response.json() as { data?: Array<{ embedding: number[] }> }
      if (!data.data || data.data.length !== texts.length) {
        return {
          ok: false,
          error: {
            kind: 'invalid-payload',
            message: `Embedding payload count mismatch (expected ${texts.length}, got ${data.data?.length ?? 0})`,
          },
        }
      }
      return { ok: true, vectors: data.data.map(({ embedding }) => embedding) }
    } catch (error) {
      const aborted = typeof error === 'object' && error !== null
        && ((error as { name?: unknown }).name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR')
      return {
        ok: false,
        error: {
          kind: aborted ? 'timeout' : 'network',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Shared OpenAI-compatible /models listing with a hard 5-second timeout.
 * Empty result on any failure — model listing never throws to the caller.
 */
async function listEndpointModels(url: string, key: string): Promise<string[]> {
  if (!url || !key) return []
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  try {
    const response = await fetch(`${url}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!response.ok) return []
    const data = await response.json() as { data?: Array<{ id: string }> }
    return (data.data ?? []).map(({ id }) => id).filter(Boolean)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
