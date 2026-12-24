import type { AgentCallSource, JsonSchemaObject } from "../../types";
import type { CreateVercelAIToolsOptions, VercelAiExecutableTool } from "../export";
import { createProviderToolNameMap } from "../export";
import { copySchema } from "../schema/copy";
import { setOwnProperty } from "../shared/objects";
import type { AgentBridge } from "./agent-bridge";
import { getDefaultBridge } from "./default-bridge";
import { createCombinedSignal } from "./signals";

/**
 * Adapts registered `AgentBridge` tools into a `{ [toolName]: { description, inputSchema, execute } }`
 * record compatible with Vercel AI SDK `generateText` / `streamText`.
 * Every invocation routes through `bridge.callTool()` for schema validation,
 * human-in-the-loop approvals, rate limiting, output sanitization, and audit logging.
 */
export function createVercelAITools<TSchema = JsonSchemaObject>(
  bridge: AgentBridge = getDefaultBridge(),
  options: CreateVercelAIToolsOptions<TSchema> = {}
): Record<string, VercelAiExecutableTool<TSchema>> {
  const includeSet = options.include ? new Set(options.include) : null;
  const excludeSet = options.exclude ? new Set(options.exclude) : null;
  const rewriteNames = options.rewriteNames ?? true;
  const throwOnError = options.throwOnError ?? true;
  const source: AgentCallSource = options.source ?? "bridge";

  const selected = bridge.listTools().filter((tool) => {
    if (includeSet && !includeSet.has(tool.name)) return false;
    if (excludeSet?.has(tool.name)) return false;
    return true;
  });

  const nameMap = rewriteNames
    ? createProviderToolNameMap(selected.map((tool) => tool.name))
    : null;

  const wrapSchema = options.jsonSchema;
  const out: Record<string, VercelAiExecutableTool<TSchema>> = {};
  for (const tool of selected) {
    const exportedName = nameMap ? (nameMap.get(tool.name) ?? tool.name) : tool.name;
    const originalName = tool.name;
    const entry: VercelAiExecutableTool<TSchema> = {
      description: tool.description,
      inputSchema: wrapSchema
        ? wrapSchema(copySchema(tool.inputSchema))
        : (copySchema(tool.inputSchema) as unknown as TSchema),
      execute: async (args: unknown, execOptions?: { abortSignal?: AbortSignal }) => {
        const combined = createCombinedSignal(options.signal, execOptions?.abortSignal);
        try {
          const result = await bridge.callTool(originalName, args ?? {}, {
            source,
            ...(combined.signal !== undefined ? { signal: combined.signal } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
          });
          if (!result.ok && throwOnError) {
            const prefix = result.code ? `[${result.code}] ` : "";
            throw new Error(`${prefix}${result.error ?? "Tool execution failed"}`);
          }
          return throwOnError ? result.data : result;
        } finally {
          combined.cleanup();
        }
      }
    };
    setOwnProperty(out as Record<string, unknown>, exportedName, entry);
  }

  return out;
}
