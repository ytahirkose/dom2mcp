import type { PlaywrightPageLike } from "../../playwright";
import { waitForPageReady } from "../../playwright";
import { warn } from "../text";
import { PageError } from "./errors";
import type { GuardedPage } from "./guarded-page";

/** How long a document may take to load before the bridge wait starts anyway. */
const LOAD_LIMIT_MS = 25_000;
const POLL_INTERVAL_MS = 50;
/** A main thread busy with app start-up may need this long to answer one poll. */
const MIN_ANSWER_MS = 2_000;

/**
 * Polls for `window.__DOM2MCP__` from the first moment of the document, so a resource that never
 * finishes loading does not delay a bridge that is already there. Gives up `waitMs` after load.
 */
export async function waitForDom2McpBridge(
  page: GuardedPage,
  url: string,
  waitMs: number
): Promise<boolean> {
  const answerMs = Math.max(waitMs, MIN_ANSWER_MS);
  let deadline = Date.now() + LOAD_LIMIT_MS + waitMs;
  let loaded = false;
  let found = false;
  do {
    try {
      const state = await page.evaluateNow(() => {
        const w = window as unknown as { __DOM2MCP__?: { listTools?: unknown } };
        return {
          found: typeof w.__DOM2MCP__?.listTools === "function",
          loaded: document.readyState === "complete"
        };
      }, answerMs);
      found = state.found;
      if (state.loaded && !loaded) {
        loaded = true;
        deadline = Date.now() + waitMs;
      }
    } catch (error) {
      // A redirect in progress: poll the next document. Everything else is final.
      if (!(error instanceof PageError && error.code === "PAGE_NAVIGATED")) throw error;
      loaded = false;
      deadline = Math.max(deadline, Date.now() + waitMs);
    }
    if (!found) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  } while (!found && Date.now() < deadline);

  if (found && waitMs > 0) await waitForSettledTools(page, url, waitMs);
  if (!found) {
    warn(
      `Warning: window.__DOM2MCP__ was not found on ${url} within ${waitMs}ms after load. ` +
        "No page tools will be listed. Make sure the app mounts an AgentBridge with exposeGlobal enabled, " +
        "or increase the wait with --wait <ms> / DOM2MCP_BRIDGE_TIMEOUT_MS."
    );
  }
  await page.markReady();
  return found;
}

async function waitForSettledTools(page: GuardedPage, url: string, waitMs: number): Promise<void> {
  const direct = {
    evaluate: (fn: (arg: unknown) => unknown, arg: unknown) =>
      page.evaluateNow(fn, waitMs + MIN_ANSWER_MS, arg)
  } as PlaywrightPageLike;
  const settled = await waitForPageReady(direct, waitMs).catch(() => false);
  if (!settled) {
    warn(`Warning: window.__DOM2MCP__.whenReady() on ${url} did not settle within ${waitMs}ms.`);
  }
}
