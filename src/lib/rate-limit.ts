// One token per request, refilled continuously. Keep memory bounded even with many distinct keys.
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(private readonly maxKeys = 10_000) {}

  consume(key: string, capacity: number, windowMs: number, now = Date.now()): number {
    const previous = this.buckets.get(key);
    const rate = capacity / windowMs;
    const available = previous
      ? Math.min(capacity, previous.tokens + Math.max(0, now - previous.updatedAt) * rate)
      : capacity;
    if (available < 1) return Math.ceil((1 - available) / rate);

    this.buckets.delete(key);
    if (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(key, { tokens: available - 1, updatedAt: now });
    return 0;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const taskSubmitLimiter = new TokenBucketLimiter();
export const reviewSubmitLimiter = new TokenBucketLimiter();
export const reviewSessionLimiter = new TokenBucketLimiter();
