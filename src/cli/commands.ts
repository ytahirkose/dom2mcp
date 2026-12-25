import { getPageContext, getPageTools } from "../playwright";
import type { RegisteredToolInfo } from "../types";
import { HELP_TEXT, parseCliArgs, toConnectOptions } from "./args";
import { connectToPage } from "./browser/connect";
import { PageError } from "./browser/errors";
import { DOM2MCP_VERSION } from "./config";
import { startPageCall } from "./page-call";
import { cleanText, errorMessage, hideUrlCredentials, toTerminalJson, warn } from "./text";
import type { CliResult, CliRuntimeDeps, Dom2McpPageSession } from "./types";

/** One line of page text; the page must not be able to forge lines or send terminal escapes. */
const clean = (text: string) => cleanText(text, 8_192, false);

function formatListHuman(
  url: string,
  pageTools: RegisteredToolInfo[],
  context: Record<string, unknown>
): string {
  const tools = pageTools.filter(Boolean); // the page can return anything
  const lines: string[] = [
    `[dom2mcp] ${url} — ${tools.length} tool(s), ${Object.keys(context).length} context key(s)`
  ];

  if (tools.length === 0) {
    lines.push("", "Tools: (none detected on window.__DOM2MCP__)");
  } else {
    lines.push("", "Tools:");
    for (const tool of tools) {
      const flags = [
        tool.destructive ? "destructive" : null,
        tool.readOnlyHint ? "readOnly" : null,
        `confirm=${tool.confirm}`
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(clean(`- ${tool.name} (${flags}): ${tool.description}`));
    }
  }

  const ctxKeys = Object.keys(context);
  if (ctxKeys.length > 0) {
    lines.push("", "Context:");
    for (const key of ctxKeys) {
      lines.push(clean(`- ${key}: ${JSON.stringify(context[key])}`));
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Executes `dom2mcp` CLI commands (`list`, `call`, `--version`, `--help`) with injectable runtime deps.
 */
export async function runCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<CliResult> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    return { exitCode: 1, output: `${parsed.error}\n\n${HELP_TEXT}` };
  }

  if (parsed.command === "version") {
    return { exitCode: 0, output: `dom2mcp v${DOM2MCP_VERSION}\n` };
  }

  if (parsed.command === "help") {
    return { exitCode: 0, output: HELP_TEXT };
  }

  if (parsed.command === "mcp") {
    return {
      exitCode: 0,
      output: `Ready to start stdio MCP server for ${parsed.url}\n`
    };
  }

  const connectPage = deps.connectPage ?? connectToPage;
  let session: Dom2McpPageSession | null = null;
  try {
    session = deps.page
      ? { page: deps.page, close: async () => undefined }
      : await connectPage(parsed.url, toConnectOptions(parsed));
    const { page } = session;
    const url = hideUrlCredentials(parsed.url);

    if (parsed.command === "list") {
      const [tools, context] = await Promise.all([getPageTools(page), getPageContext(page)]);
      const output = parsed.json
        ? `${toTerminalJson({ url, tools, context }, 2)}\n`
        : formatListHuman(url, tools, context);
      return { exitCode: 0, output };
    }

    const result = await startPageCall(page, "1", parsed.toolName, parsed.args);
    if (result.code === "APPROVAL_TIMEOUT" && !parsed.headed) {
      warn("The browser is headless, so nobody can approve. Use --headed to see the page.");
    }
    return { exitCode: result.ok ? 0 : 1, output: `${toTerminalJson(result, 2)}\n` };
  } catch (error) {
    const note =
      error instanceof PageError && error.mayHaveRun && parsed.command === "call"
        ? " The tool may have run; check the page state before you call it again."
        : "";
    return {
      exitCode: 1,
      output: `[dom2mcp] Error: ${cleanText(errorMessage(error), 16_384, true)}${note}\n`
    };
  } finally {
    await session?.close().catch(() => undefined);
  }
}
