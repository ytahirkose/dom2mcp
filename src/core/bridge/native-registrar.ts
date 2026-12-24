import type {
  AgentCallOptions,
  AgentCallResult,
  NativeErrorDetails,
  NativeModelContext,
  NativeModelContextClient,
  NativeModelContextTool,
  RegisteredToolInfo
} from "../../types";
import {
  getNativeModelContextInfo,
  safeCallNative,
  warnDeclarativeDuplicate
} from "./native-context";
import { isAbortSignalLike } from "./signals";

export interface NativeRegistrarHost {
  listTools: () => Iterable<RegisteredToolInfo>;
  callTool: (
    name: string,
    args: unknown,
    options: AgentCallOptions
  ) => Promise<AgentCallResult<unknown>>;
  onError?: (error: unknown, details: NativeErrorDetails) => void;
}

/** `provideContext()` replaces the whole tool list; used only when `registerTool()` is missing. */
const usesProvideContext = (mc: NativeModelContext): boolean =>
  typeof mc.registerTool !== "function" && typeof mc.provideContext === "function";

/**
 * Mirrors the bridge's tools into the browser's native WebMCP `modelContext`. Every native call is
 * guarded: an error in the experimental browser API never reaches the page.
 */
export class NativeRegistrar {
  private readonly controllers = new Map<string, AbortController>();
  private readonly registered = new Set<string>();
  /** Rejected by the browser (name taken); tried again when the browser's tool list changes. */
  private readonly rejected = new Set<string>();
  private watched: EventTarget | null = null;

  constructor(private readonly host: NativeRegistrarHost) {}

  register(info: RegisteredToolInfo, { isRetry = false }: { isRetry?: boolean } = {}): void {
    const { mc } = getNativeModelContextInfo();
    if (!mc) return;

    if (typeof mc.registerTool === "function") {
      this.controllers.get(info.name)?.abort();
      const controller = new AbortController();
      this.controllers.set(info.name, controller);
      this.registered.add(info.name);
      const tool = this.toNativeTool(info);
      safeCallNative(
        () => mc.registerTool?.(tool, { signal: controller.signal }),
        (error) => {
          // Unregistered (or replaced) in the meantime: the browser reports our own abort.
          if (controller.signal.aborted) return;
          this.registered.delete(info.name);
          this.rejected.add(info.name);
          this.watchToolList(mc);
          if (isRetry) return; // reported the first time
          warnDeclarativeDuplicate(error, info.name);
          this.host.onError?.(error, { operation: "registerTool", toolName: info.name });
        }
      );
    } else if (typeof mc.provideContext === "function") {
      this.registered.add(info.name);
      this.provideAll(mc);
    }
  }

  /** Registers every tool that is not registered natively yet. */
  registerMissing(): void {
    const { mc } = getNativeModelContextInfo();
    if (!mc) return;
    const tools = Array.from(this.host.listTools());
    if (typeof mc.registerTool === "function") {
      for (const info of tools) {
        if (!this.registered.has(info.name)) this.register(info);
      }
    } else if (typeof mc.provideContext === "function" && tools.length > 0) {
      this.provideAll(mc);
    }
  }

  /**
   * Removes one tool. `syncList: false` skips re-sending the list to a `provideContext()`-only
   * browser, for callers that send it themselves right after.
   */
  unregister(name: string, { syncList = true }: { syncList?: boolean } = {}): void {
    this.registered.delete(name);
    this.rejected.delete(name);
    const controller = this.controllers.get(name);
    this.controllers.delete(name);
    controller?.abort();

    const { mc } = getNativeModelContextInfo();
    if (!mc) return;
    if (typeof mc.unregisterTool === "function") {
      this.call(() => mc.unregisterTool?.(name), { operation: "unregisterTool", toolName: name });
    } else if (syncList && usesProvideContext(mc)) {
      const isEmpty = Array.from(this.host.listTools()).length === 0;
      if (isEmpty && typeof mc.clearContext === "function") this.clear(mc);
      else this.provideAll(mc);
    }
  }

  unregisterAll(): void {
    for (const info of Array.from(this.host.listTools())) {
      this.unregister(info.name, { syncList: false });
    }
    this.watched?.removeEventListener("toolchange", this.retryRejected);
    this.watched = null;

    const { mc } = getNativeModelContextInfo();
    if (!mc || !usesProvideContext(mc)) return;
    if (typeof mc.clearContext === "function") this.clear(mc);
    else this.call(() => mc.provideContext?.({ tools: [] }), { operation: "provideContext" });
  }

  waitForToolsUntil(promise: Promise<unknown>): void {
    const { mc } = getNativeModelContextInfo();
    if (typeof mc?.waitForToolsUntil !== "function") return;
    this.call(() => mc.waitForToolsUntil?.(promise), { operation: "waitForToolsUntil" });
  }

  private watchToolList(mc: NativeModelContext): void {
    const target = mc as NativeModelContext & Partial<EventTarget>;
    if (this.watched || typeof target.addEventListener !== "function") return;
    this.watched = target as EventTarget;
    this.watched.addEventListener("toolchange", this.retryRejected);
  }

  private readonly retryRejected = (): void => {
    if (this.rejected.size === 0) return;
    for (const info of Array.from(this.host.listTools())) {
      if (this.rejected.has(info.name) && !this.registered.has(info.name)) {
        this.register(info, { isRetry: true });
      }
    }
  };

  private clear(mc: NativeModelContext): void {
    this.call(() => mc.clearContext?.(), { operation: "clearContext" });
  }

  private provideAll(mc: NativeModelContext): void {
    const tools = Array.from(this.host.listTools(), (info) => this.toNativeTool(info));
    this.call(() => mc.provideContext?.({ tools }), { operation: "provideContext" });
  }

  private call(fn: () => unknown, details: NativeErrorDetails): void {
    safeCallNative(fn, (error) => this.host.onError?.(error, details));
  }

  private toNativeTool(info: RegisteredToolInfo): NativeModelContextTool {
    return {
      name: info.name,
      ...(info.title !== undefined ? { title: info.title } : {}),
      description: info.description,
      inputSchema: info.inputSchema,
      ...(info.outputSchema !== undefined ? { outputSchema: info.outputSchema } : {}),
      annotations: {
        readOnlyHint: info.readOnlyHint,
        destructiveHint: info.destructive,
        consequentialHint: info.consequentialHint,
        ...(info.untrustedContentHint ? { untrustedContentHint: true } : {}),
        ...(info.debugging ? { debugging: true } : {})
      },
      execute: async (args: Record<string, unknown>, client?: NativeModelContextClient) => {
        // Chrome 153+ calls `execute(input, { signal })`; older builds passed a
        // client with `requestUserInteraction`. Forward the agent's signal so a
        // cancelled call aborts the pending approval and the handler.
        const signal = isAbortSignalLike(client?.signal) ? client?.signal : undefined;
        const result = await this.host.callTool(info.name, args ?? {}, {
          source: "webmcp",
          client,
          ...(signal ? { signal } : {})
        });
        if (!result.ok) {
          throw new Error(result.error ?? "Tool execution failed");
        }
        // With an `outputSchema` the agent expects a value matching it (Chrome
        // JSON-serializes whatever execute returns), not an MCP-style wrapper.
        if (info.outputSchema !== undefined) {
          return result.data ?? null;
        }
        const text =
          typeof result.data === "string" ? result.data : JSON.stringify(result.data ?? null);
        return { content: [{ type: "text", text }] };
      }
    };
  }
}
