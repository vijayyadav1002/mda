export const LOGIN_RATE_LIMIT_MAX = 10;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;
export const TOO_MANY_LOGIN_ATTEMPTS_MESSAGE =
  'Too many login attempts. Please try again later.';

export class LoginRateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(options?: { max?: number; windowMs?: number; now?: () => number }) {
    this.max = options?.max ?? LOGIN_RATE_LIMIT_MAX;
    this.windowMs = options?.windowMs ?? LOGIN_RATE_LIMIT_WINDOW_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  consume(key: string): { allowed: boolean; retryAfterMs: number } {
    const current = this.now();
    const cutoff = current - this.windowMs;

    if (this.hits.size > 1000) {
      for (const [k, timestamps] of this.hits) {
        const recent = timestamps.filter((t) => t > cutoff);
        if (recent.length === 0) {
          this.hits.delete(k);
        } else {
          this.hits.set(k, recent);
        }
      }
    }

    const existing = this.hits.get(key);
    const recent = existing ? existing.filter((t) => t > cutoff) : [];

    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      const retryAfterMs = Math.max(0, this.windowMs - (current - recent[0]));
      return { allowed: false, retryAfterMs };
    }

    recent.push(current);
    this.hits.set(key, recent);
    return { allowed: true, retryAfterMs: 0 };
  }

  reset(): void {
    this.hits.clear();
  }
}

export const loginRateLimiter = new LoginRateLimiter();
