import { MAX_TIMER_MS, resolveBridgeWaitMs, resolveCallTimeoutMs } from "../config";
import { errorMessage, warn } from "../text";
import type { ConnectPageOptions, Dom2McpPageSession } from "../types";
import type { CdpClient } from "./cdp-client";
import { findBrowserExecutable } from "./executable";
import { createGuardedPage } from "./guarded-page";
import { launchBrowser } from "./launch";
import { checkLoadedPage, NAVIGATION_TIMEOUT_MS, navigationError } from "./navigation";
import { allowedOriginKeys } from "./origin";
import { waitForDom2McpBridge } from "./page-bridge";

interface EvaluateReply {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** Opens one page in the browser and binds commands and events to it. */
class CdpPage {
  private constructor(
    private readonly client: CdpClient,
    private readonly sessionId: string
  ) {
    // Without its page the browser is of no use, and a crashed renderer never answers pending
    // commands. Closing the connection rejects those and ends the browser.
    client.on("Target.detachedFromTarget", (params) => {
      if ((params as { sessionId?: string }).sessionId === sessionId) client.close();
    });
    this.on("Inspector.targetCrashed", () => client.close());
  }

  static async open(client: CdpClient): Promise<CdpPage> {
    const { targetId } = await client.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank"
    });
    const { sessionId } = await client.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true
    });
    return new CdpPage(client, sessionId);
  }

  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    return this.client.send<T>(method, params, { sessionId: this.sessionId, timeoutMs });
  }

  on(method: string, listener: (params: unknown) => void): void {
    this.client.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) listener(params);
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    const reply = await this.send<EvaluateReply>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      // The guarded page reports the timeout; this one only drops the pending command afterwards.
      Math.min(resolveCallTimeoutMs() + 5_000, MAX_TIMER_MS)
    );
    const failure = reply.exceptionDetails;
    if (failure) {
      throw new Error(failure.exception?.description || failure.text || "Page evaluation failed.");
    }
    return reply.result?.value;
  }

  /** Returns the HTTP status of the document (0 when there is none, e.g. for file: URLs). */
  async navigate(url: string): Promise<number> {
    const statusByLoader = new Map<string, number>();
    this.on("Network.responseReceived", (params) => {
      const { type, loaderId, response } = params as {
        type: string;
        loaderId: string;
        response: { status: number };
      };
      if (type === "Document") statusByLoader.set(loaderId, response.status);
    });
    await this.send("Network.enable");
    const { errorText, loaderId = "" } = await this.send<{
      errorText?: string;
      loaderId?: string;
    }>("Page.navigate", { url }, NAVIGATION_TIMEOUT_MS).catch((error) => {
      throw navigationError(url, errorMessage(error));
    });
    if (errorText) throw navigationError(url, errorText);
    // Not awaited: a page that blocks its main thread would delay the answer.
    this.send("Network.disable").catch(() => undefined);
    return statusByLoader.get(loaderId) ?? 0;
  }

  /** In a headless browser nobody can answer a dialog, and an open one blocks every command. */
  dismissDialogs(): void {
    this.on("Page.javascriptDialogOpening", (params) => {
      const { type, message } = params as { type: string; message: string };
      warn(`Dismissed a page dialog (${type}): ${JSON.stringify(message.slice(0, 200))}`);
      // Accepting "beforeunload" lets the navigation it interrupts go on.
      this.send("Page.handleJavaScriptDialog", { accept: type === "beforeunload" }).catch(
        () => undefined
      );
    });
  }
}

export async function connectViaNodeCdp(
  url: string,
  options: ConnectPageOptions = {}
): Promise<Dom2McpPageSession> {
  const browserBin = findBrowserExecutable();
  if (!browserBin) {
    throw new Error(
      "No browser found. Install Chrome/Chromium/Edge or Playwright (`npm i -D playwright && npx playwright install chromium`), or set DOM2MCP_BROWSER_PATH."
    );
  }

  const { client, close } = await launchBrowser(browserBin, options);
  try {
    await client.send("Browser.setDownloadBehavior", { behavior: "deny" });
    const cdpPage = await CdpPage.open(client);
    if (!options.headed) cdpPage.dismissDialogs();
    await cdpPage.send("Page.enable");
    const status = await cdpPage.navigate(url);

    const waitMs = resolveBridgeWaitMs(options.bridgeWaitMs);
    const page = createGuardedPage(
      {
        evaluate: (expression) => cdpPage.evaluate(expression),
        isClosed: () => client.isClosed,
        kill: () => client.close()
      },
      allowedOriginKeys(url, options.allowedOrigins),
      (guarded) => waitForDom2McpBridge(guarded, url, waitMs)
    );
    checkLoadedPage(url, status, await waitForDom2McpBridge(page, url, waitMs));
    return { page, close, isClosed: () => client.isClosed };
  } catch (error) {
    await close();
    throw error;
  }
}
