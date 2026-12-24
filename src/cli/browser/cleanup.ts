import type { Dom2McpPageSession } from "../types";

/** Cleanup callbacks for browsers/profiles opened by this process (used on SIGINT/SIGTERM). */
const activeSessionCleanups = new Set<() => Promise<void>>();

/**
 * Synchronous last-resort cleanups (kill spawned browser, remove temp profile) for
 * browsers that are still starting up when the process exits.
 */
const syncExitCleanups = new Set<() => void>();

let exitHookInstalled = false;

export function registerSyncExitCleanup(fn: () => void): () => void {
  if (!exitHookInstalled && typeof process !== "undefined" && typeof process.on === "function") {
    exitHookInstalled = true;
    process.on("exit", runSyncExitCleanups);
  }
  syncExitCleanups.add(fn);
  return () => {
    syncExitCleanups.delete(fn);
  };
}

export function runSyncExitCleanups(): void {
  for (const fn of Array.from(syncExitCleanups)) {
    syncExitCleanups.delete(fn);
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

export function trackSession(session: Dom2McpPageSession): Dom2McpPageSession {
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    activeSessionCleanups.delete(close);
    await session.close();
  };
  activeSessionCleanups.add(close);
  return { page: session.page, close, isClosed: session.isClosed };
}

/**
 * Closes every browser session opened by this process (headless browser + temp profile).
 */
export async function closeAllSessions(): Promise<void> {
  await Promise.all(Array.from(activeSessionCleanups, (close) => close().catch(() => undefined)));
}
