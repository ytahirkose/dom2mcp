import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveBridgeWaitMs } from "../config";
import type { ConnectPageOptions, Dom2McpPageSession } from "../types";
import { createGuardedPage } from "./guarded-page";
import { checkLoadedPage, NAVIGATION_TIMEOUT_MS } from "./navigation";
import { allowedOriginKeys } from "./origin";
import { waitForDom2McpBridge } from "./page-bridge";

interface PlaywrightPage {
  evaluate: (expression: string) => Promise<unknown>;
  goto: (url: string, opts?: Record<string, unknown>) => Promise<{ status: () => number } | null>;
  on: (event: string, listener: (arg: unknown) => void) => unknown;
  isClosed: () => boolean;
}

export interface PlaywrightBrowser {
  newPage: (opts?: Record<string, unknown>) => Promise<PlaywrightPage>;
  close: () => Promise<void>;
}

export interface PlaywrightModuleLike {
  chromium?: { launch?: (opts?: Record<string, unknown>) => Promise<PlaywrightBrowser> };
}

export async function tryLoadPlaywright(): Promise<PlaywrightModuleLike | null> {
  const projectRequire = createRequire(path.join(process.cwd(), "package.json"));
  for (const pkgName of ["playwright", "playwright-core"]) {
    // The project's own copy first, then one installed next to dom2mcp.
    for (const locate of [
      () => pathToFileURL(projectRequire.resolve(pkgName)).href,
      () => pkgName
    ]) {
      try {
        const mod = (await import(locate())) as {
          default?: PlaywrightModuleLike;
        } & PlaywrightModuleLike;
        const pw = mod.default ?? mod;
        if (pw?.chromium?.launch) return pw;
      } catch {
        // Not installed there.
      }
    }
  }
  return null;
}

/** Opens `url` in an already launched browser, and closes the browser when that fails. */
export async function connectViaPlaywright(
  browser: PlaywrightBrowser,
  url: string,
  options: ConnectPageOptions
): Promise<Dom2McpPageSession> {
  const close = () => browser.close().catch(() => undefined);
  try {
    const pwPage = await browser.newPage({
      viewport: options.headed ? null : { width: 1280, height: 800 },
      acceptDownloads: false
    });
    let gone = false;
    const markGone = () => {
      gone = true;
    };
    // Playwright does not end a pending evaluate() when the renderer crashes.
    pwPage.on("crash", () => {
      markGone();
      void close();
    });
    pwPage.on("close", markGone);
    // Playwright dismisses dialogs itself unless there is a listener; headed, a human answers them.
    if (options.headed) pwPage.on("dialog", () => undefined);

    const response = await pwPage.goto(url, {
      waitUntil: "commit",
      timeout: NAVIGATION_TIMEOUT_MS
    });

    const waitMs = resolveBridgeWaitMs(options.bridgeWaitMs);
    const isClosed = () => gone || pwPage.isClosed();
    const page = createGuardedPage(
      {
        evaluate: (expression) => pwPage.evaluate(expression),
        isClosed,
        kill: () => {
          markGone();
          void close();
        }
      },
      allowedOriginKeys(url, options.allowedOrigins),
      (guarded) => waitForDom2McpBridge(guarded, url, waitMs)
    );
    checkLoadedPage(url, response?.status() ?? 0, await waitForDom2McpBridge(page, url, waitMs));
    return { page, close, isClosed };
  } catch (error) {
    await close();
    throw error;
  }
}
