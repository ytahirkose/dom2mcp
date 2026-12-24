import { DOM2MCP_VERSION, MAX_TIMER_MS } from "./config";
import type { ConnectPageOptions } from "./types";

export const HELP_TEXT: string = `dom2mcp v${DOM2MCP_VERSION} — Local Stdio MCP Bridge & Inspector for Web Apps

Usage:
  npx dom2mcp mcp <url> [options]
  npx dom2mcp list <url> [--json] [options]
  npx dom2mcp call <url> <toolName> [argsJson] [options]

Commands:
  mcp <url>                       Start zero-dependency stdio JSON-RPC 2.0 MCP server
                                  connected to <url> (Playwright or local Chrome/Edge)
  list <url> [--json]             List registered window.__DOM2MCP__ tools & page context
  call <url> <toolName> [json]    Invoke a live page tool and print JSON result

Options:
  --wait <ms>                     Max time to wait for window.__DOM2MCP__ after page
                                  load (default 5000; env DOM2MCP_BRIDGE_TIMEOUT_MS)
  --headed                        Show the browser window. Needed for tools that wait for
                                  the approval of a human
  --allow-origin <origin>         Also allow the page to be on this origin, e.g. after a
                                  redirect (repeatable). Others than that of <url> are refused
  --no-sandbox                    Start the browser without its sandbox (some containers need
                                  it). Only for pages you trust
  -v, --version                   Show version number
  -h, --help                      Show this help message

Environment:
  DOM2MCP_BROWSER_PATH / CHROME_PATH   Browser executable, used when Playwright is not
                                       installed or has no browser
  DOM2MCP_CDP_TIMEOUT_MS               Time limit for one page operation, including the wait
                                       for an approval (default 120000)
  DOM2MCP_BRIDGE_TIMEOUT_MS            Default for --wait
  DOM2MCP_MAX_MESSAGE_BYTES            Max stdio JSON-RPC message size in bytes (default 16777216)

Requirements:
  Node >= 22.12, and Chrome/Chromium/Edge or project-installed \`playwright\` / \`playwright-core\`.

Claude Code MCP Setup:
  claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000
`;

/** Options of every command that opens the page. */
interface PageOptions {
  waitMs?: number;
  headed?: boolean;
  allowedOrigins?: string[];
  noSandbox?: boolean;
}

export type ParsedCliArgs =
  | { ok: true; command: "version" }
  | { ok: true; command: "help" }
  | ({ ok: true; command: "mcp"; url: string } & PageOptions)
  | ({ ok: true; command: "list"; url: string; json: boolean } & PageOptions)
  | ({
      ok: true;
      command: "call";
      url: string;
      toolName: string;
      args: Record<string, unknown>;
    } & PageOptions)
  | { ok: false; error: string };

export function toConnectOptions(options: PageOptions): ConnectPageOptions {
  const { waitMs, headed, allowedOrigins, noSandbox } = options;
  return { bridgeWaitMs: waitMs, headed, allowedOrigins, noSandbox };
}

function normalizeTargetUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const candidate =
    /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) || trimmed.startsWith("file://")
      ? trimmed
      : /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)
        ? `http://${trimmed}`
        : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new UsageError(
      `Invalid URL "${rawUrl}". Provide a full http://, https://, or file:// URL.`
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") {
    throw new UsageError(
      `Unsupported URL protocol "${parsed.protocol}". Use http://, https://, or file://.`
    );
  }

  return parsed.href;
}

class UsageError extends Error {}

function parseWait(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`Invalid --wait value: ${value} (expected milliseconds)`);
  }
  return Math.min(Number(value), MAX_TIMER_MS);
}

function parseOrigin(value: string): string {
  const url = normalizeTargetUrl(value);
  const { pathname, search, hash, protocol } = new URL(url);
  if (protocol === "file:" || pathname !== "/" || search || hash) {
    throw new UsageError(
      `Invalid --allow-origin value: ${value} (expected an origin such as https://example.com)`
    );
  }
  return new URL(url).origin;
}

/** Splits the arguments after the command into positionals, page options and --json. */
function parseOptions(command: string, args: string[]) {
  const positionals: string[] = [];
  const options: PageOptions = {};
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const [, flag = arg, inlineValue] = /^(--(?:wait|allow-origin))=(.*)$/s.exec(arg) ?? [];
    const value = (description: string): string => {
      const found = inlineValue ?? args[++i];
      if (found === undefined) throw new UsageError(`${flag} requires ${description}`);
      return found;
    };
    if (flag === "--wait") {
      options.waitMs = parseWait(value("a value in milliseconds"));
    } else if (flag === "--allow-origin") {
      options.allowedOrigins = [...(options.allowedOrigins ?? []), parseOrigin(value("an origin"))];
    } else if (flag === "--headed") {
      options.headed = true;
    } else if (flag === "--no-sandbox") {
      options.noSandbox = true;
    } else if (flag === "--json" && command === "list") {
      json = true;
    } else if (flag.startsWith("-")) {
      throw new UsageError(`Unknown ${command} option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, options, json };
}

function parseToolArgs(argsJson: string | undefined): Record<string, unknown> {
  if (argsJson === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch {
    throw new UsageError(`Invalid JSON for argsJson: ${argsJson}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError('argsJson must be a JSON object (e.g. \'{"sku":"kb_75"}\').');
  }
  return parsed as Record<string, unknown>;
}

const USAGE = {
  mcp: "dom2mcp mcp <url>",
  list: "dom2mcp list <url> [--json]",
  call: "dom2mcp call <url> <toolName> [argsJson]"
};

function parseCommand(command: keyof typeof USAGE, args: string[]): ParsedCliArgs {
  const { positionals, options, json } = parseOptions(command, args);
  const [rawUrl, toolName, argsJson] = positionals;
  if (!rawUrl) throw new UsageError(`Missing target URL. Usage: ${USAGE[command]}`);
  if (command === "call" && !toolName) {
    throw new UsageError(`Missing tool name. Usage: ${USAGE.call}`);
  }
  const unexpected = positionals[command === "call" ? 3 : 1];
  if (unexpected !== undefined) throw new UsageError(`Unexpected argument: ${unexpected}`);

  const url = normalizeTargetUrl(rawUrl);
  if (command === "mcp") return { ok: true, command, url, ...options };
  if (command === "list") return { ok: true, command, url, json, ...options };
  return {
    ok: true,
    command,
    url,
    toolName: toolName!,
    args: parseToolArgs(argsJson),
    ...options
  };
}

/**
 * Parses CLI arguments for `dom2mcp` (`mcp`, `list`, `call`, `--version`, `--help`).
 */
export function parseCliArgs(argv: string[]): ParsedCliArgs {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    return { ok: true, command: "help" };
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    return { ok: true, command: "version" };
  }
  const [command, ...args] = argv;
  if (command !== "mcp" && command !== "list" && command !== "call") {
    return { ok: false, error: `Unknown command or option: ${command}` };
  }
  try {
    return parseCommand(command, args);
  } catch (error) {
    if (error instanceof UsageError) return { ok: false, error: error.message };
    throw error;
  }
}
