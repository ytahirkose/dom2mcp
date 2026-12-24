import { RATE_WINDOW_MS } from "./constants";

const MAX_TRACKED_NAMES = 256;

/** Sliding one-minute window per tool name. */
export class RateLimiter {
  private readonly calls = new Map<string, number[]>();

  /** Counts a call and returns true, or returns false when the limit is used up. */
  tryAcquire(name: string, maxPerMinute: number | undefined): boolean {
    if (typeof maxPerMinute !== "number" || !(maxPerMinute > 0)) return true;
    const now = Date.now();
    if (this.calls.size > MAX_TRACKED_NAMES) this.dropExpired(now);
    const recent = (this.calls.get(name) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    this.calls.set(name, recent);
    if (recent.length >= maxPerMinute) return false;
    recent.push(now);
    return true;
  }

  /** Names are kept after unregistering, so re-registering a tool does not reset its limit. */
  private dropExpired(now: number): void {
    for (const [name, times] of this.calls) {
      if (now - (times[times.length - 1] ?? 0) >= RATE_WINDOW_MS) this.calls.delete(name);
    }
  }

  clear(): void {
    this.calls.clear();
  }
}
