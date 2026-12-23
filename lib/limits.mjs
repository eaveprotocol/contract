// Shared upstream quotas. No addresses or wallet identifiers enter the buckets.
export function quota(max, interval = 60_000, clock = () => performance.now()) {
  const starts = [];
  return () => {
    const now = clock();
    while (starts.length && now - starts[0] >= interval) starts.shift();
    if (starts.length >= max) return false;
    starts.push(now);
    return true;
  };
}
export async function limitedJSON(response, maxBytes = 4 * 1024 * 1024) {
  if (
    !response.ok ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') ||
    Number(response.headers.get('content-length') || 0) > maxBytes ||
    !response.body
  ) {
    await response.body?.cancel();
    throw Error('Invalid query response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0,
    data = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error('Response size limit exceeded');
      data += decoder.decode(value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}
