// DSH 0.4 renamed the RPC without changing the paged event request.
// Only an absent method should fall back; other host errors must remain visible.
export async function readSessionPage(call, request) {
  const args = { request }
  return (await call('session/events', args, { allowNotFound: true }))
    ?? await call('session/page', args)
}
