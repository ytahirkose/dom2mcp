import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { errorMessage } from "../text";
import type { ConnectPageOptions } from "../types";
import { CdpClient } from "./cdp-client";
import { registerSyncExitCleanup } from "./cleanup";
import { createProfileDir, removeProfileDir, removeStaleProfiles } from "./profile";

const START_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 3_000;

export interface LaunchedBrowser {
  client: CdpClient;
  close: () => Promise<void>;
}

export function browserArgs(profileDir: string, options: ConnectPageOptions): string[] {
  return [
    ...(options.headed ? [] : ["--headless=new", "--disable-gpu"]),
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    // The page is opened through CDP, so there is no start page whose events could be mixed up.
    "--no-startup-window",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-sync",
    "--mute-audio",
    ...(options.noSandbox ? ["--no-sandbox"] : [])
  ];
}

function hasExited(child: ChildProcess): boolean {
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

function killTree(child: ChildProcess): void {
  if (hasExited(child)) return;
  if (process.platform === "win32") {
    // child.kill() ends only the main process there; helpers would keep profile files locked.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  child.kill("SIGKILL");
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off("exit", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once("exit", done);
  });
}

export function startupError(browserBin: string, reason: string, stderr: string): Error {
  const details = stderr.trim().slice(-2_000);
  const hint = /sandbox/i.test(details)
    ? "\nThe browser sandbox is not available here. Allow unprivileged user namespaces for the browser " +
      "(do not run it as root), or, only for pages you trust, start dom2mcp with --no-sandbox."
    : "";
  return new Error(
    `Could not start ${browserBin}: ${reason}${details ? `\n${details}` : ""}${hint}`
  );
}

export async function launchBrowser(
  browserBin: string,
  options: ConnectPageOptions
): Promise<LaunchedBrowser> {
  removeStaleProfiles();
  const profileDir = createProfileDir();
  const child = spawn(browserBin, browserArgs(profileDir, options), {
    // fd 3: commands to the browser, fd 4: its replies and events.
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]
  });
  const unregisterExitCleanup = registerSyncExitCleanup(() => {
    killTree(child);
    removeProfileDir(profileDir);
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-32_768);
  });
  const client = new CdpClient(child.stdio[3] as Writable, child.stdio[4] as Readable);

  const close = async (): Promise<void> => {
    if (!client.isClosed) {
      // Lets the browser end its helpers; closing the pipe has the same effect as a fallback.
      void client.send("Browser.close", {}, { timeoutMs: EXIT_TIMEOUT_MS }).catch(() => undefined);
    }
    await waitForExit(child, EXIT_TIMEOUT_MS);
    client.close();
    if (!hasExited(child)) {
      killTree(child);
      await waitForExit(child, EXIT_TIMEOUT_MS);
    }
    removeProfileDir(profileDir);
    unregisterExitCleanup();
  };

  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(error));
    child.once("exit", (code, signal) => reject(new Error(`exited with ${signal ?? code}`)));
  });
  failed.catch(() => undefined); // also fires on every normal exit later
  try {
    await Promise.race([
      client.send("Browser.getVersion", {}, { timeoutMs: START_TIMEOUT_MS }).catch((error) => {
        // A closed pipe is reported just before the exit code; prefer the exit code.
        if (!client.isClosed) throw error;
        return failed;
      }),
      failed
    ]);
  } catch (error) {
    await close();
    throw startupError(browserBin, errorMessage(error), stderr);
  }
  return { client, close };
}
