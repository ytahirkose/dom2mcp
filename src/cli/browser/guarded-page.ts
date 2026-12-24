import type { PlaywrightPageLike } from "../../playwright";
import { resolveCallTimeoutMs } from "../config";
import { cleanText, errorMessage } from "../text";
import { PageError } from "./errors";

/** Largest JSON value (UTF-16 code units) read from the page in one evaluation. */
export const MAX_PAGE_RESULT_LENGTH: number = 4 * 1024 * 1024;

const PROBE_TIMEOUT_MS = 2_000;

/** Set on `window` once the bridge wait for that document is over. */
const READY_FLAG = "__dom2mcpCliReady";

/** What each browser backend provides; everything else about page access is shared. */
export interface PageBackend {
  /** Evaluates a JavaScript expression in the page and awaits it. */
  evaluate: (expression: string) => Promise<unknown>;
  /** Marks the session as unusable, so the next request opens a new one. */
  kill: () => void;
  isClosed: () => boolean;
}

export interface GuardedPage extends PlaywrightPageLike {
  /** Evaluation that does not wait for the document to be ready (used by that wait itself). */
  evaluateNow<R>(fn: () => R | Promise<R>, timeoutMs: number): Promise<R>;
  evaluateNow<R, Arg>(fn: (arg: Arg) => R | Promise<R>, timeoutMs: number, arg: Arg): Promise<R>;
  markReady: () => Promise<void>;
}

/** `prefix + payload` strings returned by the wrapper expression. */
const Reply = {
  WrongOrigin: "O",
  NewDocument: "N",
  TooLarge: "L",
  Undefined: "U",
  Value: "V"
} as const;

/**
 * Wraps a page function with the checks that must be atomic with it. The origin check comes first
 * and calls nothing the page could have replaced, because the expression contains the arguments.
 */
function guardExpression(call: string, allowedOrigins: string[], needsReady: boolean): string {
  const originOk = allowedOrigins
    .map((origin) => `origin === ${JSON.stringify(origin)}`)
    .join(" || ");
  return `(async () => {
    "use strict";
    const origin = location.protocol + "//" + location.host;
    if (!(${originOk})) return "${Reply.WrongOrigin}" + origin;
    ${needsReady ? `if (window.${READY_FLAG} !== true) return "${Reply.NewDocument}";` : ""}
    const value = await ${call};
    const json = JSON.stringify(value);
    if (json === undefined) return "${Reply.Undefined}";
    if (json.length > ${MAX_PAGE_RESULT_LENGTH}) return "${Reply.TooLarge}" + json.length;
    return "${Reply.Value}" + json;
  })()`;
}

const NAVIGATED_RE =
  /Inspected target navigated or closed|Execution context was destroyed|Cannot find (default execution )?context|Frame was detached/i;

function originError(origin: string): PageError {
  const shown = cleanText(origin, 256, false);
  return new PageError(
    "ORIGIN_NOT_ALLOWED",
    `The page is now on ${shown}, which is not the origin of the configured URL. ` +
      `Nothing was run there. If this is expected, add --allow-origin ${shown}`,
    false
  );
}

/**
 * The page object used by the CLI, for both Playwright and CDP. Every evaluation checks the
 * origin, has a time limit and a size limit, and waits for the bridge of a new document first.
 */
export function createGuardedPage(
  backend: PageBackend,
  allowedOrigins: string[],
  waitUntilReady: (page: GuardedPage) => Promise<unknown>
): GuardedPage {
  let readying: Promise<unknown> | null = null;

  const withTimeout = async (expression: string, timeoutMs: number): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        backend.evaluate(expression),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new PageError("PAGE_TIMEOUT", `The page did not answer in ${timeoutMs}ms.`, true)
              ),
            timeoutMs
          );
        })
      ]);
    } catch (error) {
      if (error instanceof PageError) throw error;
      if (backend.isClosed()) {
        throw new PageError("BROWSER_CLOSED", "The browser page was closed.", true);
      }
      if (NAVIGATED_RE.test(errorMessage(error))) {
        throw new PageError("PAGE_NAVIGATED", "The page navigated during the operation.", true);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  /** A blocked main thread never recovers by itself: replace the session. */
  const killIfUnresponsive = async (): Promise<void> => {
    try {
      await withTimeout("1", PROBE_TIMEOUT_MS);
    } catch {
      backend.kill();
    }
  };

  const run = async <R>(
    fn: (arg: never) => unknown,
    arg: unknown,
    timeoutMs: number,
    needsReady: boolean
  ): Promise<R> => {
    // JSON.parse, not an object literal: there a "__proto__" key would set the prototype.
    const argument = arg === undefined ? "" : `JSON.parse(${JSON.stringify(JSON.stringify(arg))})`;
    const call = `(${fn.toString()})(${argument})`;
    const expression = guardExpression(call, allowedOrigins, needsReady);
    // More than one try only when the document changed before `fn` was started.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const reply = String(await withTimeout(expression, timeoutMs));
      const payload = reply.slice(1);
      switch (reply[0]) {
        case Reply.WrongOrigin:
          throw originError(payload);
        case Reply.TooLarge:
          throw new PageError(
            "RESULT_TOO_LARGE",
            `The result has ${Number(payload)} characters; the limit is ${MAX_PAGE_RESULT_LENGTH}.`,
            true
          );
        case Reply.Undefined:
          return undefined as R;
        case Reply.Value:
          // The page can replace JSON.stringify, so its own size check is not enough.
          if (payload.length > MAX_PAGE_RESULT_LENGTH) {
            throw new PageError("RESULT_TOO_LARGE", "The result is too large.", true);
          }
          return JSON.parse(payload) as R;
        case Reply.NewDocument:
          readying ??= waitUntilReady(page).finally(() => {
            readying = null;
          });
          await readying;
          break;
        default:
          throw new Error("Unexpected reply from the page.");
      }
    }
    throw new PageError("PAGE_NAVIGATED", "The page keeps navigating.", false);
  };

  const page: GuardedPage = {
    async evaluate<R, Arg>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R> {
      try {
        return await run<R>(fn as (arg: never) => unknown, arg, resolveCallTimeoutMs(), true);
      } catch (error) {
        if (error instanceof PageError && error.code === "PAGE_TIMEOUT") await killIfUnresponsive();
        throw error;
      }
    },
    evaluateNow<R, Arg>(fn: (arg: Arg) => R | Promise<R>, timeoutMs: number, arg?: Arg) {
      return run<R>(fn as (arg: never) => unknown, arg, timeoutMs, false);
    },
    async markReady() {
      await withTimeout(
        `void Object.defineProperty(window, "${READY_FLAG}", { value: true })`,
        PROBE_TIMEOUT_MS
      );
    }
  };
  return page;
}
