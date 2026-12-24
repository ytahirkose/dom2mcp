import type { PlaywrightPageLike } from "../playwright";
import type { AgentCallOptions, AgentCallResult } from "../types";

/** `window` property with the AbortController of every running CLI call, by call id. */
interface RunningCalls {
  __dom2mcpCliCalls?: Record<string, AbortController>;
}

/** Calls a page tool; `abortPageCall()` with the same `callId` stops it. */
export function startPageCall(
  page: PlaywrightPageLike,
  callId: string,
  name: string,
  args: Record<string, unknown>
): Promise<AgentCallResult> {
  return page.evaluate(
    async ({ callId, name, args }) => {
      const w = window as unknown as RunningCalls & {
        __DOM2MCP__?: {
          callTool?: (n: string, a: unknown, o: AgentCallOptions) => Promise<AgentCallResult>;
        };
      };
      if (typeof w.__DOM2MCP__?.callTool !== "function") {
        return {
          ok: false,
          error: "dom2mcp bridge (window.__DOM2MCP__) is not available on this page",
          code: "BRIDGE_NOT_FOUND",
          auditId: "",
          durationMs: 0
        };
      }
      if (!w.__dom2mcpCliCalls) w.__dom2mcpCliCalls = {};
      const calls = w.__dom2mcpCliCalls;
      const controller = new AbortController();
      calls[callId] = controller;
      try {
        return await w.__DOM2MCP__.callTool(name, args, {
          source: "mcp-cli",
          signal: controller.signal
        });
      } finally {
        delete calls[callId];
      }
    },
    { callId, name, args }
  );
}

export async function abortPageCall(page: PlaywrightPageLike, callId: string): Promise<void> {
  await page.evaluate((id) => {
    (window as unknown as RunningCalls).__dom2mcpCliCalls?.[id]?.abort();
  }, callId);
}
