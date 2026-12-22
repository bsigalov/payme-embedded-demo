// Per-address request limits for PUBLIC_MODE: a sliding window kept in memory.
export function createLimiter() {
  const hits = new Map(); // "bucket|ip" -> timestamps (ms) inside the window
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (!v.length || now - v.at(-1) > 3_600_000) hits.delete(k);
  }, 60_000);
  sweep.unref();
  // true when this request is over the limit (and is not counted)
  return function over(bucket, ip, max, windowMs) {
    const key = `${bucket}|${ip}`;
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    const blocked = list.length >= max;
    if (!blocked) list.push(now);
    hits.set(key, list);
    return blocked;
  };
}

// Behind a reverse proxy (TRUST_PROXY=1) the visitor is the LAST X-Forwarded-For entry, the one the proxy itself appended;
// earlier entries are whatever the visitor sent. Without a proxy the socket address is the visitor.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff.at(-1);
  }
  return req.socket.remoteAddress || 'unknown';
}
