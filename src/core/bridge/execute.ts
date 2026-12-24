import { BridgeControlError } from "./errors";
import { clampTimeoutMs } from "./signals";

/**
 * Runs a tool handler with timeout / abort handling. The handler receives a combined `AbortSignal`
 * that fires when the caller's signal aborts OR the timeout elapses, so cooperative handlers can
 * stop in-flight work (e.g. pass it to `fetch`).
 */
export async function executeWithControls<T>(
  run: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    throw new BridgeControlError("ABORTED", "aborted", "Tool execution aborted");
  }

  const controller = new AbortController();
  const execution = Promise.resolve().then(() => run(controller.signal));

  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
  if (effectiveTimeoutMs === undefined && !signal) {
    return execution;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    const stop = (error: BridgeControlError, reason: unknown): void => {
      // Reject first: a handler that throws on abort must not win the race.
      reject(error);
      controller.abort(reason);
    };
    if (signal) {
      onAbort = () => {
        const error = new BridgeControlError("ABORTED", "aborted", "Tool execution aborted");
        stop(error, signal.reason ?? error);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (effectiveTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        const error = new BridgeControlError(
          "EXECUTION_TIMEOUT",
          "timeout",
          `Tool execution timed out after ${effectiveTimeoutMs}ms`
        );
        stop(error, error);
      }, effectiveTimeoutMs);
    }
  });

  try {
    return await Promise.race([interrupted, execution]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
