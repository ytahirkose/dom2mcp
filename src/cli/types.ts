import type { PlaywrightPageLike } from "../playwright";

export interface CliResult {
  exitCode: number;
  output: string;
}

export interface Dom2McpPageSession {
  page: PlaywrightPageLike;
  close: () => Promise<void>;
  /** True once the browser, its page or the connection is gone. The MCP server then reconnects. */
  isClosed?: () => boolean;
}

export interface ConnectPageOptions {
  /** Max time to wait for `window.__DOM2MCP__` after load (ms). */
  bridgeWaitMs?: number;
  /** Show the browser window, so a human can answer approval dialogs. */
  headed?: boolean;
  /** Origins the page may end up on besides the origin of the target URL. */
  allowedOrigins?: string[];
  /** Start the browser without its sandbox (some containers cannot run it). */
  noSandbox?: boolean;
}

export interface CliRuntimeDeps {
  page?: PlaywrightPageLike;
  connectPage?: (url: string, options?: ConnectPageOptions) => Promise<Dom2McpPageSession>;
}
