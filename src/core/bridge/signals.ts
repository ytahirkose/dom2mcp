import { MAX_TIMEOUT_MS } from "./constants";

export function clampTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.min(timeoutMs, MAX_TIMEOUT_MS);
}

export function isAbortSignalLike(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function"
  );
}

export function createCombinedSignal(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const noop = () => undefined;
  if (!a) return { signal: b, cleanup: noop };
  if (!b) return { signal: a, cleanup: noop };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([a, b]), cleanup: noop };
  }
  if (a.aborted) return { signal: a, cleanup: noop };
  if (b.aborted) return { signal: b, cleanup: noop };
  if (typeof AbortController === "undefined") return { signal: b, cleanup: noop };
  const controller = new AbortController();
  const onAbortA = (): void => controller.abort(a.reason);
  const onAbortB = (): void => controller.abort(b.reason);
  a.addEventListener("abort", onAbortA, { once: true });
  b.addEventListener("abort", onAbortB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener("abort", onAbortA);
      b.removeEventListener("abort", onAbortB);
    }
  };
}
