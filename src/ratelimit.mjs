// ratelimit.mjs — token bucket for TPS + fixed-window counter for RPM.
//
// In-memory by default: a single-process gateway doesn't need Redis, and a
// local Map measurably beats a network hop on the hot path. Swap `store` for a
// Redis client if this ever runs more than one replica.
// ponytail: single-process only. Multi-replica needs a shared store.

export class TokenBucket {
  constructor() {
    this.buckets = new Map(); // keyId -> {tokens, last, tps}
  }

  // Reserve `cost` tokens. Returns {ok, retryAfter} — retryAfter in seconds.
  take(keyId, tps, cost = 1, now = Date.now()) {
    if (!tps) return { ok: true };
    let b = this.buckets.get(keyId);
    if (!b || b.tps !== tps) { b = { tokens: tps, last: now, tps }; this.buckets.set(keyId, b); }
    // refill: a bucket holds one second's worth, refilled continuously
    const elapsed = (now - b.last) / 1000;
    b.tokens = Math.min(tps, b.tokens + elapsed * tps);
    b.last = now;
    if (b.tokens >= cost) { b.tokens -= cost; return { ok: true, remaining: Math.floor(b.tokens) }; }
    const need = cost - b.tokens;
    return { ok: false, remaining: 0, retryAfter: Math.ceil((need / tps) * 10) / 10 };
  }

  // Reserve the input cost up front, then settle the real total once usage is known.
  settle(keyId, tps, actualCost, reserved = 1, now = Date.now()) {
    if (!tps) return;
    const b = this.buckets.get(keyId);
    if (!b) return;
    b.tokens = Math.max(0, Math.min(tps, b.tokens + reserved - actualCost));
    b.last = now;
  }

  drop(keyId) { this.buckets.delete(keyId); }
}

export class WindowCounter {
  constructor({ maxEntries = Infinity } = {}) {
    this.wins = new Map(); // keyId -> {count, resetAt, limit}
    this.maxEntries = maxEntries;
  }

  // Fixed window per minute, anchored to the key's FIRST request rather than to
  // wall-clock minutes. A wall-aligned window lets a client straddling :59.9 → :00.1
  // take 2x the limit; anchoring to first use removes that edge.
  hit(keyId, limit, now = Date.now()) {
    if (!limit) return { ok: true };
    const winSize = 60_000;
    let w = this.wins.get(keyId);
    if (!w || w.limit !== limit || now >= w.resetAt) {
      if (!w && this.wins.size >= this.maxEntries) {
        const oldest = this.wins.keys().next().value;
        if (oldest !== undefined) this.wins.delete(oldest);
      }
      w = { count: 0, resetAt: now + winSize, limit };
      this.wins.set(keyId, w);
    }
    if (w.count >= limit) {
      return { ok: false, remaining: 0, retryAfter: Math.ceil((w.resetAt - now) / 1000) };
    }
    w.count++;
    return { ok: true, remaining: limit - w.count };
  }

  drop(keyId) { this.wins.delete(keyId); }
}

export const buckets = new TokenBucket();
export const windows = new WindowCounter();

// periodic sweep so a deleted/idle key can't leak memory
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets.buckets) if (now - b.last > 300_000) buckets.drop(k);
  for (const [k, w] of windows.wins) if (now >= w.resetAt + 60_000) windows.drop(k);
}, 60_000).unref?.();
