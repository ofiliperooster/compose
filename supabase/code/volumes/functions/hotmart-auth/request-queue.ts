type Reserve = (pauseMs?: number) => Promise<number>;

export async function hotmartFetch(input: string | URL, init: RequestInit,
  timeoutMs: number, reserve: Reserve) {
  const hostname = new URL(input).hostname;
  if (!['api-sec-vlc.hotmart.com', 'developers.hotmart.com'].includes(hostname)) {
    return fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }
  const slot = await reserve();
  if (slot < 0) throw new Error('hotmart_queue_busy');
  if (slot > 0) await new Promise(resolve => setTimeout(resolve, slot));

  const response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const remaining = response.headers.get('RateLimit-Remaining')
    ?? response.headers.get('X-RateLimit-Remaining-Minute');
  if (response.status === 429 || remaining === '0') {
    const retryAfter = response.headers.get('Retry-After');
    const reset = response.headers.get('RateLimit-Reset');
    const seconds = retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter)
      : retryAfter && Number.isFinite(Date.parse(retryAfter)) ? (Date.parse(retryAfter) - Date.now()) / 1000
      : Number(reset || 60);
    await reserve(Math.max(1000, Math.min(120000, Math.ceil((Number.isFinite(seconds) ? seconds : 60) * 1000))));
  }
  if (!response.ok) console.warn('hotmart_api_response', { status: response.status });
  return response;
}
