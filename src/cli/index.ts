#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCliArgs, toConnectOptions } from "./args";
import { closeAllSessions, runSyncExitCleanups } from "./browser/cleanup";
import { runCli } from "./commands";
import { createDom2McpServer, SHUTDOWN_GRACE_MS } from "./mcp/server";

/**
 * True when this file is the program that was started, also through a symlink (`.bin/dom2mcp`).
 * (`import.meta.main` needs a newer Node than `engines` asks for.)
 */
export function isDirectExecution(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url
): boolean {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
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
