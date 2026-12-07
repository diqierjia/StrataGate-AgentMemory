/** Follow causes so adapters may wrap a terminal provider failure. */
export function isTerminalModelError(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const value = error as { retryable?: unknown; bili_final?: unknown; cause?: unknown };
    if (value.retryable === false || value.bili_final === true) return true;
    error = value.cause;
  }
  return false;
}
