#!/usr/bin/env node
import fs from "node:fs";
import { parseCliArgs, toConnectOptions } from "./args";
import { closeAllSessions, runSyncExitCleanups } from "./browser/cleanup";
import { runCli } from "./commands";
import { createDom2McpServer, SHUTDOWN_GRACE_MS } from "./mcp/server";

/**
 * Detects direct CLI execution reliably even when invoked via symlinks (`.bin/dom2mcp`).
 */
export function isDirectExecution(
  argv1: string | undefined = typeof process !== "undefined" && Array.isArray(process.argv)
    ? process.argv[1]
    : undefined,
  isRequireMain = typeof require !== "undefined" &&
    typeof module !== "undefined" &&
    require.main === module
): boolean {
  if (isRequireMain) return true;
  if (typeof argv1 !== "string" || !argv1) return false;
  try {
    const resolved = fs.realpathSync(argv1);
    return (
      resolved.endsWith("cli.cjs") || resolved.endsWith("cli.js") || resolved.endsWith("cli.ts")
    );
  } catch {
    return argv1.endsWith("cli.cjs") || argv1.endsWith("cli.js") || argv1.endsWith("cli.ts");
  }
}

/**
 * Closes any open headless browser + temp profile on SIGINT/SIGTERM/SIGHUP, then
 * exits with the conventional `128 + signal` code.
 */
function installSignalHandlers(onShutdown: () => Promise<void>): void {
  let shuttingDown = false;
  const signals: Array<[NodeJS.Signals, number]> = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129]
  ];
  for (const [signal, exitCode] of signals) {
    process.once(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const forceExit = setTimeout(() => process.exit(exitCode), 5_000);
      forceExit.unref?.();
      void onShutdown()
        .catch(() => undefined)
        .finally(() => {
          runSyncExitCleanups();
          process.exit(exitCode);
        });
    });
  }
}

if (isDirectExecution()) {
  const argv = process.argv.slice(2);
  const parsed = parseCliArgs(argv);
  if (parsed.ok && parsed.command === "mcp") {
    const server = createDom2McpServer({ url: parsed.url, ...toConnectOptions(parsed) });
    installSignalHandlers(async () => {
      await server.close();
      await closeAllSessions();
    });
    server.startStdio();
    // Normally the process ends by itself once the browser is closed. This is for what may still
    // hang then, e.g. a browser that was just starting; the "exit" hook cleans up after it.
    const exitSoon = () => {
      setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS + 3_000).unref();
    };
    process.stdin.on("end", exitSoon);
    process.stdout.on("error", exitSoon);
  } else {
    installSignalHandlers(closeAllSessions);
    // The reader left early, e.g. `dom2mcp list ... | head`.
    process.stdout.on("error", () => process.exit(0));
    void runCli(argv).then((result) => {
      if (result.exitCode === 0) {
        process.stdout.write(result.output);
      } else {
        process.stderr.write(result.output);
        process.exitCode = result.exitCode;
      }
    });
  }
}

export { type ParsedCliArgs, parseCliArgs } from "./args";
export { closeAllSessions } from "./browser/cleanup";
export { connectToPage } from "./browser/connect";
export { runCli } from "./commands";
export { DOM2MCP_VERSION } from "./config";
export { handleMcpMessage } from "./mcp/requests";
export { createDom2McpServer } from "./mcp/server";
export type {
  Dom2McpServer,
  Dom2McpServerOptions,
  JsonRpcRequest,
  JsonRpcResponse
} from "./mcp/types";
export type { CliResult, CliRuntimeDeps, ConnectPageOptions, Dom2McpPageSession } from "./types";
