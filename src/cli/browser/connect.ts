import { errorMessage, warn } from "../text";
import type { ConnectPageOptions, Dom2McpPageSession } from "../types";
import { trackSession } from "./cleanup";
import { connectViaNodeCdp } from "./node-cdp";
import type { PlaywrightBrowser } from "./playwright";
import { connectViaPlaywright, tryLoadPlaywright } from "./playwright";

/**
 * Connects to a live URL using project-installed `playwright` / `playwright-core`,
 * falling back to zero-dependency local Chrome/Chromium/Edge via Node CDP.
 */
export async function connectToPage(
  url: string,
  options: ConnectPageOptions = {}
): Promise<Dom2McpPageSession> {
  return trackSession(await connectToPageUntracked(url, options));
}

async function connectToPageUntracked(
  url: string,
  options: ConnectPageOptions
): Promise<Dom2McpPageSession> {
  const pw = await tryLoadPlaywright();
  if (!pw?.chromium?.launch) return connectViaNodeCdp(url, options);

  let browser: PlaywrightBrowser;
  try {
    browser = await pw.chromium.launch({
      headless: !options.headed,
      // Playwright turns the sandbox off unless told otherwise.
      chromiumSandbox: !options.noSandbox
    });
  } catch (launchError) {
    // Typical: playwright-core without a downloaded browser. Only a failed launch falls back; an
    // error of the page itself would just happen again, after loading the page twice.
    warn(
      `Playwright could not start its browser, using a local one: ${errorMessage(launchError).split("\n")[0]}`
    );
    return connectViaNodeCdp(url, options);
  }
  return connectViaPlaywright(browser, url, options);
}
