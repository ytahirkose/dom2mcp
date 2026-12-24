import {
  createProviderToolNameMap,
  exportToolsForProvider,
  type AnthropicExportedTool,
  type CreateVercelAIToolsOptions,
  type McpExportedTool,
  type OpenAiExportedTool,
  type ToolExportFormat,
  type VercelAiExecutableTool,
  type VercelAiExportedTool
} from "./export";
import { sanitizeAgentOutput } from "./sanitize";
import { toJsonSchema, validateArgs, warnRejectedSchemaPatterns } from "./schema";
import type {
  AgentAuditEntry,
  AgentAuditStatus,
  AgentBatchCallItem,
  AgentBatchOptions,
  AgentBridgeOptions,
  AgentBridgeSnapshot,
  AgentCallOptions,
  AgentCallResult,
  AgentCallSource,
  AgentContextEntry,
  AgentToolDefinition,
  AuditLogFilter,
  ConfirmPolicy,
  NativeErrorDetails,
  FormToolAttributes,
  JsonSchemaObject,
  McpResourceContent,
  McpResourceDescriptor,
  NativeModelContext,
  NativeModelContextClient,
  NativeModelContextTool,
  PendingApproval,
  RegisteredToolInfo,
  SanitizeOptions,
  WebMcpSupportInfo
} from "../types";

declare const __DOM2MCP_VERSION__: string | undefined;

// Injected from package.json by tsup (build) and vitest (tests).
const DOM2MCP_VERSION =
  typeof __DOM2MCP_VERSION__ !== "undefined" ? __DOM2MCP_VERSION__ : "0.0.0-dev";

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const CONTEXT_RESOURCE_PREFIX = "dom2mcp://context/";
const MAX_TIMEOUT_MS = 2_147_483_647;

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function clampTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.min(timeoutMs, MAX_TIMEOUT_MS);
}

interface InternalToolEntry {
  token: symbol;
  definition: AgentToolDefinition<unknown, unknown>;
  info: RegisteredToolInfo;
}

interface InternalPendingEntry {
  approval: PendingApproval;
  resolve: (approved: boolean) => void;
  reject: (err: BridgeControlError) => void;
  cleanup: () => void;
}

class BridgeControlError extends Error {
  readonly code: string;
  readonly auditStatus: AgentAuditStatus;

  constructor(code: string, auditStatus: AgentAuditStatus, message: string) {
    super(message);
    this.name = "BridgeControlError";
    this.code = code;
    this.auditStatus = auditStatus;
  }
}

export interface Dom2McpWindowGlobal {
  version: string;
  listTools: () => RegisteredToolInfo[];
  callTool: <T = unknown>(
    name: string,
    args?: unknown,
    options?: AgentCallOptions
  ) => Promise<AgentCallResult<T>>;
  getContext: () => Record<string, AgentContextEntry>;
  listResources: () => McpResourceDescriptor[];
  readResource: (uri: string) => McpResourceContent | null;
  whenReady: () => Promise<void>;
  detectWebMcpSupport: () => WebMcpSupportInfo;
  getPendingApprovals?: () => PendingApproval[];
  approve?: (id: string) => boolean;
  reject?: (id: string, reason?: string) => boolean;
  getAuditLog?: () => AgentAuditEntry[];
  bridge?: AgentBridge;
}

declare global {
  interface Window {
    __DOM2MCP__?: Dom2McpWindowGlobal;
  }
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_AUDIT_ENTRIES = 200;
const DEFAULT_CONTEXT_TOOL_NAME = "get_page_context";
const RATE_WINDOW_MS = 60_000;

const mountedGlobalBridges = new Set<AgentBridge>();
const globalBindingOwners = new WeakMap<Dom2McpWindowGlobal, AgentBridge>();

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function"
  );
}

function getNativeModelContextInfo(): {
  mc: NativeModelContext | undefined;
  namespace: "document" | "navigator" | null;
} {
  if (typeof window === "undefined") {
    return { mc: undefined, namespace: null };
  }

  if (typeof document !== "undefined") {
    const doc = document as Document & { modelContext?: NativeModelContext };
    if (doc.modelContext && typeof doc.modelContext === "object") {
      return { mc: doc.modelContext, namespace: "document" };
    }
  }

  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & { modelContext?: NativeModelContext };
    if (nav.modelContext && typeof nav.modelContext === "object") {
      return { mc: nav.modelContext, namespace: "navigator" };
    }
  }

  return { mc: undefined, namespace: null };
}

function safeCallNative(
  fn: () => unknown,
  onError?: (error: unknown) => void
): void {
  const report = (error: unknown): void => {
    if (!onError) return;
    try {
      onError(error);
    } catch {
      // A throwing error reporter must never break the bridge
    }
  };
  try {
    Promise.resolve(fn()).catch((error: unknown) => {
      // Never allow async native WebMCP rejections to leak unhandled
      report(error);
    });
  } catch (error) {
    // Never allow synchronous experimental browser API errors to break fallback registration
    report(error);
  }
}

const warnedDuplicateNames = new Set<string>();

/**
 * Chrome registers `<form toolname="...">` as a declarative tool by itself, so an
 * imperative `registerTool()` with the same name is rejected (`InvalidStateError`).
 * The agent then sees the form-derived schema instead of the registered one (no
 * Zod schema, annotations or output schema). Warn once per name in that case.
 */
function warnDeclarativeDuplicate(error: unknown, toolName: string): void {
  if (warnedDuplicateNames.has(toolName)) return;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name !== "InvalidStateError" || typeof document === "undefined") return;
  let hasForm = false;
  try {
    hasForm = Array.from(document.querySelectorAll("form[toolname]")).some(
      (form) => form.getAttribute("toolname")?.trim() === toolName
    );
  } catch {
    hasForm = false;
  }
  if (!hasForm) return;
  warnedDuplicateNames.add(toolName);
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(
      `[dom2mcp] Native WebMCP rejected registerTool("${toolName}"): a <form toolname="${toolName}"> is already registered declaratively by the browser, so agents see the form-derived schema. Pass \`declarative: false\` (or \`"auto"\`) to useAgentAction, or remove the form's toolname attribute.`
    );
  }
}

/**
 * Inspects the runtime environment for native Chrome WebMCP
 * (`document.modelContext` first, falling back to `navigator.modelContext`).
 * Safe to call during SSR (`typeof window === "undefined"`).
 */
export function detectWebMcpSupport(): WebMcpSupportInfo {
  if (typeof window === "undefined") {
    return {
      supported: false,
      environment: "ssr",
      namespace: null,
      hasNavigator: false,
      hasDocument: false,
      hasModelContext: false,
      hasRegisterTool: false,
      hasUnregisterTool: false,
      hasProvideContext: false
    };
  }

  const hasNavigator = typeof navigator !== "undefined";
  const hasDocument = typeof document !== "undefined";
  const { mc, namespace } = getNativeModelContextInfo();
  const hasModelContext = Boolean(mc);
  const hasRegisterTool = typeof mc?.registerTool === "function";
  const hasUnregisterTool = typeof mc?.unregisterTool === "function";
  const hasProvideContext = typeof mc?.provideContext === "function";

  return {
    supported: hasModelContext && (hasRegisterTool || hasProvideContext),
    environment: "browser",
    namespace,
    hasNavigator,
    hasDocument,
    hasModelContext,
    hasRegisterTool,
    hasUnregisterTool,
    hasProvideContext
  };
}

function resolveSanitizeOptions(
  toolOpt: boolean | SanitizeOptions | undefined,
  bridgeOpt: boolean | SanitizeOptions | undefined
): SanitizeOptions | null {
  if (toolOpt === false || (toolOpt === undefined && bridgeOpt === false)) {
    return null;
  }
  const base = typeof bridgeOpt === "object" && bridgeOpt !== null ? bridgeOpt : {};
  const override = typeof toolOpt === "object" && toolOpt !== null ? toolOpt : {};
  return { ...base, ...override };
}

/** Whether two values look the same in an approval prompt. */
function isSameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false; // cyclic / BigInt arguments
  }
}

/**
 * Core WebMCP + fallback agent bridge managing tool registration, schema validation,
 * human-in-the-loop approvals, rate limiting, output sanitization, live page context,
 * and structured audit logging.
 */
export class AgentBridge {
  private readonly options: Required<
    Pick<
      AgentBridgeOptions,
      | "defaultConfirm"
      | "approvalTimeoutMs"
      | "maxAuditEntries"
      | "exposeGlobal"
      | "unsafeExposeDevtools"
      | "autoMount"
      | "contextToolName"
    >
  > &
    Pick<AgentBridgeOptions, "defaultMaxCallsPerMinute" | "sanitize" | "onNativeError">;

  private readonly tools = new Map<string, InternalToolEntry>();
  private readonly contexts = new Map<string, AgentContextEntry>();
  private readonly pendingApprovals = new Map<string, InternalPendingEntry>();
  private readonly callTimestamps = new Map<string, number[]>();
  private readonly listeners = new Set<() => void>();
  private readonly toolResultListeners = new Map<
    string,
    Set<(result: AgentCallResult<unknown>) => void>
  >();
  private readonly toolStartListeners = new Set<(toolName: string) => void>();
  private readonly nativeAbortControllers = new Map<string, AbortController>();
  private readonly nativeRegisteredTools = new Set<string>();
  private readonly pendingReadyPromises = new Set<Promise<unknown>>();
  private auditLog: AgentAuditEntry[] = [];
  private snapshot: AgentBridgeSnapshot;
  private globalBinding: Dom2McpWindowGlobal | null = null;
  private contextToolToken: symbol | null = null;
  private mounted = false;

  constructor(options: AgentBridgeOptions = {}) {
    const contextToolName = options.contextToolName ?? DEFAULT_CONTEXT_TOOL_NAME;
    if (!TOOL_NAME_RE.test(contextToolName)) {
      throw new Error(
        `dom2mcp: contextToolName "${contextToolName}" must match /^[a-zA-Z0-9._-]{1,128}$/`
      );
    }

    this.options = {
      defaultConfirm: options.defaultConfirm ?? "destructive",
      approvalTimeoutMs: options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      maxAuditEntries: options.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES,
      exposeGlobal: options.exposeGlobal ?? true,
      unsafeExposeDevtools: options.unsafeExposeDevtools ?? false,
      autoMount: options.autoMount ?? true,
      contextToolName,
      defaultMaxCallsPerMinute: options.defaultMaxCallsPerMinute,
      sanitize: options.sanitize ?? true,
      onNativeError: options.onNativeError
    };

    this.snapshot = this.buildSnapshot();

    if (this.options.autoMount) {
      this.mount();
    }
  }

  private callNative(fn: () => unknown, details: NativeErrorDetails): void {
    const handler = this.options.onNativeError;
    safeCallNative(fn, (error) => {
      if (details.operation === "registerTool" && details.toolName) {
        warnDeclarativeDuplicate(error, details.toolName);
      }
      handler?.(error, details);
    });
  }

  /**
   * Attaches `window.__DOM2MCP__` (respecting existing owners and privilege isolation)
   * and ensures registered tools are synced to native WebMCP `modelContext`.
   * Safe to call repeatedly across React `<StrictMode>` remounts.
   */
  mount(): void {
    this.mounted = true;

    if (this.options.exposeGlobal && typeof window !== "undefined") {
      this.attachGlobal();
    }

    const { mc } = getNativeModelContextInfo();
    if (mc) {
      if (typeof mc.registerTool === "function") {
        for (const entry of this.tools.values()) {
          if (!this.nativeRegisteredTools.has(entry.info.name)) {
            this.registerNativeTool(entry.info);
          }
        }
      } else if (typeof mc.provideContext === "function" && this.tools.size > 0) {
        this.syncNativeProvideContext(mc);
      }
    }

    this.notify();
  }

  /**
   * Detaches `window.__DOM2MCP__` (if this bridge owns it), cancels pending
   * approvals, and removes native `modelContext` registrations without wiping
   * tool definitions so a subsequent `mount()` (e.g. React `<StrictMode>`) restores cleanly.
   */
  unmount(): void {
    this.mounted = false;

    for (const [id, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      pending.cleanup();
      pending.reject(
        new BridgeControlError("BRIDGE_UNMOUNTED", "aborted", "AgentBridge was unmounted")
      );
    }

    const { mc } = getNativeModelContextInfo();
    const hasProvideOnly =
      Boolean(mc) &&
      typeof mc?.registerTool !== "function" &&
      typeof mc?.provideContext === "function";

    for (const name of Array.from(this.tools.keys())) {
      this.unregisterNativeTool(name, false);
    }

    if (hasProvideOnly && mc) {
      if (typeof mc.clearContext === "function") {
        this.callNative(() => mc.clearContext?.(), { operation: "clearContext" });
      } else {
        this.callNative(() => mc.provideContext?.({ tools: [] }), {
          operation: "provideContext"
        });
      }
    }

    this.detachGlobal();
    this.notify();
  }

  private createGlobalBinding(): Dom2McpWindowGlobal {
    const binding: Dom2McpWindowGlobal = {
      version: DOM2MCP_VERSION,
      listTools: () => this.listTools(),
      callTool: (name, args, opts) => this.callTool(name, args, opts),
      getContext: () => this.getSanitizedContext(),
      listResources: () => this.listResources(),
      readResource: (uri) => this.readResource(uri),
      whenReady: () => this.whenReady(),
      detectWebMcpSupport: () => detectWebMcpSupport()
    };

    if (this.options.unsafeExposeDevtools) {
      binding.getPendingApprovals = () => this.getPendingApprovals();
      binding.approve = (id) => this.approve(id);
      binding.reject = (id, reason) => this.reject(id, reason);
      binding.getAuditLog = () => this.getAuditLog();
      binding.bridge = this;
    }

    return binding;
  }

  private attachGlobal(): void {
    if (typeof window === "undefined" || !this.options.exposeGlobal) return;

    if (!this.globalBinding) {
      this.globalBinding = this.createGlobalBinding();
      globalBindingOwners.set(this.globalBinding, this);
    }

    const existing = window.__DOM2MCP__;
    if (existing === undefined) {
      // Clear any stale entries from bridges whose global binding was externally deleted
      for (const candidate of Array.from(mountedGlobalBridges)) {
        if (candidate !== this) {
          mountedGlobalBridges.delete(candidate);
        }
      }
      mountedGlobalBridges.add(this);
      window.__DOM2MCP__ = this.globalBinding;
      return;
    }

    if (existing === this.globalBinding) {
      mountedGlobalBridges.add(this);
      return;
    }

    const existingOwner = globalBindingOwners.get(existing);
    if (existingOwner && existingOwner !== this) {
      mountedGlobalBridges.add(this);
      if (typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn(
          "[dom2mcp] window.__DOM2MCP__ is already owned by an active AgentBridge. Skipping overwrite to prevent clobbering active tools; pass exposeGlobal: false for secondary providers."
        );
      }
      return;
    }

    // External non-dom2mcp object present on window.__DOM2MCP__
    mountedGlobalBridges.add(this);
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn(
        "[dom2mcp] window.__DOM2MCP__ is already defined externally. Skipping overwrite."
      );
    }
  }

  private detachGlobal(): void {
    mountedGlobalBridges.delete(this);

    if (
      typeof window !== "undefined" &&
      this.globalBinding &&
      window.__DOM2MCP__ === this.globalBinding
    ) {
      delete window.__DOM2MCP__;

      for (const candidate of mountedGlobalBridges) {
        if (candidate !== this && candidate.mounted && candidate.options.exposeGlobal) {
          candidate.attachGlobal();
          break;
        }
      }
    }
  }

  private buildSnapshot(): AgentBridgeSnapshot {
    const contextObj: Record<string, AgentContextEntry> = {};
    for (const [key, entry] of this.contexts.entries()) {
      setOwnProperty(contextObj, key, entry);
    }

    return {
      tools: Array.from(this.tools.values(), (entry) => entry.info),
      pendingApprovals: Array.from(this.pendingApprovals.values(), (entry) => entry.approval),
      auditLog: [...this.auditLog],
      context: contextObj,
      webMcp: detectWebMcpSupport()
    };
  }

  private notify(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Subscribes to bridge state changes (tools, approvals, audit log, context).
   * Compatible with React's `useSyncExternalStore`.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Returns a referentially stable snapshot until the next state mutation.
   * Compatible with React's `useSyncExternalStore`.
   */
  getSnapshot = (): AgentBridgeSnapshot => {
    return this.snapshot;
  };

  /**
   * Subscribes to finalized execution results for a single tool name without
   * triggering re-renders on unrelated tools or audit log entries.
   */
  subscribeToolResult(
    name: string,
    listener: (result: AgentCallResult<unknown>) => void
  ): () => void {
    let set = this.toolResultListeners.get(name);
    if (!set) {
      set = new Set();
      this.toolResultListeners.set(name, set);
    }
    set.add(listener);
    return () => {
      const existing = this.toolResultListeners.get(name);
      if (!existing) return;
      existing.delete(listener);
      if (existing.size === 0) {
        this.toolResultListeners.delete(name);
      }
    };
  }

  /**
   * Subscribes to tool execution start events (used by `<AgentXRay />` DOM target pulse).
   */
  subscribeToolStart(listener: (toolName: string) => void): () => void {
    this.toolStartListeners.add(listener);
    return () => {
      this.toolStartListeners.delete(listener);
    };
  }

  private emitToolStart(toolName: string): void {
    for (const listener of this.toolStartListeners) {
      listener(toolName);
    }
  }

  private emitToolResult(toolName: string, result: AgentCallResult<unknown>): void {
    const set = this.toolResultListeners.get(toolName);
    if (!set) return;
    for (const listener of set) {
      listener(result);
    }
  }

  /**
   * Registers a tool on both native Chrome WebMCP (`document.modelContext` / `navigator.modelContext`)
   * and the universal fallback registry. Returns an idempotent `unregister()` cleanup function.
   */
  registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
    definition: AgentToolDefinition<TArgs, TResult>
  ): () => void {
    if (!definition.name || typeof definition.name !== "string") {
      throw new Error("dom2mcp: tool name must be a non-empty string");
    }
    if (!TOOL_NAME_RE.test(definition.name)) {
      throw new Error(
        `dom2mcp: tool name "${definition.name}" must match /^[a-zA-Z0-9._-]{1,128}$/`
      );
    }
    if (typeof definition.handler !== "function") {
      throw new Error(`dom2mcp: tool "${definition.name}" requires a handler function`);
    }

    if (this.tools.has(definition.name)) {
      this.unregisterNativeTool(definition.name, false);
    }

    const token = Symbol(definition.name);
    warnRejectedSchemaPatterns(definition.name, definition.inputSchema);
    const inputSchema = toJsonSchema(definition.inputSchema);
    const outputSchema = definition.outputSchema
      ? toJsonSchema(definition.outputSchema)
      : undefined;
    const confirm: ConfirmPolicy = definition.confirm ?? this.options.defaultConfirm;
    const destructive = Boolean(definition.destructive);
    const readOnlyHint = Boolean(definition.readOnlyHint);
    const consequentialHint =
      definition.consequentialHint !== undefined
        ? Boolean(definition.consequentialHint)
        : destructive || confirm === "always";

    const info: RegisteredToolInfo = {
      name: definition.name,
      ...(definition.title !== undefined ? { title: definition.title } : {}),
      description: definition.description,
      inputSchema,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      confirm,
      destructive,
      readOnlyHint,
      consequentialHint,
      ...(definition.untrustedContentHint ? { untrustedContentHint: true } : {}),
      ...(definition.debugging ? { debugging: true } : {}),
      ...(definition.idempotentHint !== undefined
        ? { idempotentHint: Boolean(definition.idempotentHint) }
        : {}),
      ...(definition.openWorldHint !== undefined
        ? { openWorldHint: Boolean(definition.openWorldHint) }
        : {}),
      maxCallsPerMinute: definition.maxCallsPerMinute ?? this.options.defaultMaxCallsPerMinute,
      timeoutMs: definition.timeoutMs
    };

    const typedDef = definition as unknown as AgentToolDefinition<unknown, unknown>;
    this.tools.set(definition.name, {
      token,
      definition: typedDef,
      info
    });

    this.registerNativeTool(info);
    this.notify();

    return () => {
      const current = this.tools.get(definition.name);
      if (current && current.token === token) {
        this.unregisterTool(definition.name);
      }
    };
  }

  private buildNativeTool(info: RegisteredToolInfo): NativeModelContextTool {
    const tool: NativeModelContextTool = {
      name: info.name,
      description: info.description,
      inputSchema: info.inputSchema,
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
        const result = await this.callTool(info.name, args ?? {}, {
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
          typeof result.data === "string"
            ? result.data
            : JSON.stringify(result.data ?? null);
        return {
          content: [{ type: "text", text }]
        };
      }
    };

    if (info.title !== undefined) {
      tool.title = info.title;
    }
    if (info.outputSchema !== undefined) {
      tool.outputSchema = info.outputSchema;
    }

    return tool;
  }

  private syncNativeProvideContext(mc: NativeModelContext): void {
    if (typeof mc.provideContext !== "function") return;
    const tools = Array.from(this.tools.values(), (entry) =>
      this.buildNativeTool(entry.info)
    );
    this.callNative(() => mc.provideContext?.({ tools }), { operation: "provideContext" });
  }

  private registerNativeTool(info: RegisteredToolInfo): void {
    const { mc } = getNativeModelContextInfo();
    if (!mc) return;

    if (typeof mc.registerTool === "function") {
      const prevController = this.nativeAbortControllers.get(info.name);
      if (prevController) {
        prevController.abort();
        this.nativeAbortControllers.delete(info.name);
      }

      const controller =
        typeof AbortController !== "undefined" ? new AbortController() : undefined;
      if (controller) {
        this.nativeAbortControllers.set(info.name, controller);
      }

      const nativeTool = this.buildNativeTool(info);
      this.nativeRegisteredTools.add(info.name);
      this.callNative(
        () =>
          controller
            ? mc.registerTool?.(nativeTool, { signal: controller.signal })
            : mc.registerTool?.(nativeTool),
        { operation: "registerTool", toolName: info.name }
      );
      return;
    }

    if (typeof mc.provideContext === "function") {
      this.nativeRegisteredTools.add(info.name);
      this.syncNativeProvideContext(mc);
    }
  }

  private unregisterNativeTool(name: string, syncProvide = true): void {
    this.nativeRegisteredTools.delete(name);
    const controller = this.nativeAbortControllers.get(name);
    if (controller) {
      this.nativeAbortControllers.delete(name);
      controller.abort();
    }

    const { mc } = getNativeModelContextInfo();
    if (!mc) return;

    if (typeof mc.unregisterTool === "function") {
      this.callNative(() => mc.unregisterTool?.(name), {
        operation: "unregisterTool",
        toolName: name
      });
      return;
    }

    if (syncProvide && typeof mc.provideContext === "function" && typeof mc.registerTool !== "function") {
      if (this.tools.size === 0 && typeof mc.clearContext === "function") {
        this.callNative(() => mc.clearContext?.(), { operation: "clearContext" });
      } else {
        this.syncNativeProvideContext(mc);
      }
    }
  }

  /**
   * Unregisters a tool from both the fallback registry and native WebMCP `modelContext`.
   */
  unregisterTool(name: string): void {
    if (!this.tools.has(name)) return;
    this.tools.delete(name);
    this.unregisterNativeTool(name, true);
    this.notify();
  }

  /**
   * Returns metadata and JSON schemas for all currently registered tools.
   */
  listTools(): RegisteredToolInfo[] {
    return this.snapshot.tools;
  }

  /**
   * Chrome 160+ WebMCP readiness lifecycle hook. Registers a pending readiness
   * promise so agents waiting via `whenReady()` pause until all async route/data
   * tools finish registering. Forwards to `modelContext.waitForToolsUntil?.(promise)`
   * when supported. Rejected promises are safely absorbed so `whenReady()` never hangs.
   */
  waitUntilReady(promise: Promise<unknown>): void {
    const tracked = Promise.resolve(promise);
    this.pendingReadyPromises.add(tracked);
    const settle = (): void => {
      this.pendingReadyPromises.delete(tracked);
    };
    tracked.then(settle, settle);

    const { mc } = getNativeModelContextInfo();
    if (mc && typeof mc.waitForToolsUntil === "function") {
      this.callNative(() => mc.waitForToolsUntil?.(promise), {
        operation: "waitForToolsUntil"
      });
    }
  }

  /**
   * Resolves once all currently registered `waitUntilReady()` promises settle
   * (including rejections, and including promises added while awaiting earlier ones).
   */
  async whenReady(): Promise<void> {
    while (this.pendingReadyPromises.size > 0) {
      const batch = Array.from(this.pendingReadyPromises);
      await Promise.allSettled(batch);
    }
  }

  /**
   * Exports all currently registered tools in MCP, OpenAI, Anthropic, or Vercel AI SDK format.
   */
  exportTools(format: "mcp"): McpExportedTool[];
  exportTools(format: "openai"): OpenAiExportedTool[];
  exportTools(format: "anthropic"): AnthropicExportedTool[];
  exportTools(format: "vercel-ai"): VercelAiExportedTool[];
  exportTools(
    format: ToolExportFormat
  ):
    | McpExportedTool[]
    | OpenAiExportedTool[]
    | AnthropicExportedTool[]
    | VercelAiExportedTool[];
  exportTools(
    format: ToolExportFormat
  ):
    | McpExportedTool[]
    | OpenAiExportedTool[]
    | AnthropicExportedTool[]
    | VercelAiExportedTool[] {
    return exportToolsForProvider(this.listTools(), format);
  }

  /**
   * Executes multiple tool calls either sequentially (with optional `stopOnError`)
   * or concurrently (`parallel: true`), routing every invocation through `callTool()`.
   */
  async callToolsBatch(
    calls: readonly AgentBatchCallItem[],
    options: AgentBatchOptions = {}
  ): Promise<AgentCallResult<unknown>[]> {
    if (calls.length === 0) {
      return [];
    }

    const resolveCallOptions = (item: AgentBatchCallItem): AgentCallOptions => ({
      ...(options.source !== undefined ? { source: options.source } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...item.options
    });

    if (options.parallel) {
      return Promise.all(
        calls.map((item) => this.callTool(item.name, item.args, resolveCallOptions(item)))
      );
    }

    const results: AgentCallResult<unknown>[] = [];
    for (const item of calls) {
      const result = await this.callTool(item.name, item.args, resolveCallOptions(item));
      results.push(result);
      if (options.stopOnError && !result.ok) {
        break;
      }
    }
    return results;
  }

  /**
   * Executes a registered tool with rate limiting, schema validation,
   * optional human confirmation (integrating `client.requestUserInteraction` when available),
   * timeout/abort handling, output/error sanitization, and structured audit logging.
   */
  async callTool<T = unknown>(
    name: string,
    rawArgs: unknown = {},
    callOpts: AgentCallOptions = {}
  ): Promise<AgentCallResult<T>> {
    const startedAt = Date.now();
    const auditId = nextId("call");
    const source: AgentCallSource = callOpts.source ?? "bridge";
    const entry = this.tools.get(name);
    const sanitizeOpts = resolveSanitizeOptions(
      entry?.definition.sanitizeOutput,
      this.options.sanitize
    );

    const fail = (
      status: AgentAuditStatus,
      code: string,
      rawMessage: string,
      argsForLog: unknown = rawArgs,
      approvedBy?: "auto" | "human"
    ): AgentCallResult<T> => {
      const durationMs = Date.now() - startedAt;
      const safeMessage = this.sanitizeErrorMessage(rawMessage, sanitizeOpts);
      this.recordAudit({
        id: auditId,
        toolName: name,
        status,
        code,
        args: this.sanitizeForLog(argsForLog),
        error: safeMessage,
        durationMs,
        timestamp: startedAt,
        approvedBy,
        source
      });
      const result: AgentCallResult<T> = {
        ok: false,
        error: safeMessage,
        code,
        auditId,
        durationMs
      };
      this.emitToolResult(name, result as AgentCallResult<unknown>);
      return result;
    };

    if (!entry) {
      return fail("error", "TOOL_NOT_FOUND", `Tool "${name}" is not registered`);
    }

    if (callOpts.signal?.aborted) {
      return fail("aborted", "ABORTED", `Tool "${name}" call was aborted before start`);
    }

    const validation = await validateArgs(entry.definition.inputSchema, rawArgs);
    if (!validation.success) {
      return fail("validation_error", "VALIDATION_ERROR", validation.error);
    }

    const validatedArgs = validation.data;

    // Rate limiting counts only calls whose arguments passed validation. Calls that
    // then wait for (and possibly fail) human approval still consume quota, so an
    // agent cannot flood the user with approval prompts.
    const rateLimit = entry.info.maxCallsPerMinute;
    if (typeof rateLimit === "number" && rateLimit > 0) {
      const now = Date.now();
      const recent = (this.callTimestamps.get(name) ?? []).filter(
        (ts) => now - ts < RATE_WINDOW_MS
      );
      if (recent.length >= rateLimit) {
        this.callTimestamps.set(name, recent);
        return fail(
          "rate_limited",
          "RATE_LIMIT_EXCEEDED",
          `Rate limit exceeded for "${name}" (${rateLimit} calls/min)`,
          validatedArgs
        );
      }
      recent.push(now);
      this.callTimestamps.set(name, recent);
    }
    const needsConfirm =
      entry.info.confirm === "always" ||
      (entry.info.confirm === "destructive" && entry.info.destructive);

    let approvedBy: "auto" | "human" = "auto";
    if (needsConfirm) {
      try {
        let approvalCallbackApproved = false;
        const runApproval = async (): Promise<boolean> => {
          const res = await this.requestHumanApproval(entry.info, validatedArgs, callOpts.signal);
          approvalCallbackApproved = res === true;
          return res;
        };

        const approved =
          callOpts.client && typeof callOpts.client.requestUserInteraction === "function"
            ? await callOpts.client.requestUserInteraction(runApproval)
            : await runApproval();

        if (approved !== true || !approvalCallbackApproved) {
          throw new BridgeControlError("APPROVAL_REJECTED", "rejected", "Rejected by user");
        }
        approvedBy = "human";
      } catch (err) {
        if (err instanceof BridgeControlError) {
          return fail(err.auditStatus, err.code, err.message, validatedArgs);
        }
        const msg = err instanceof Error ? err.message : "Approval failed";
        return fail("rejected", "APPROVAL_REJECTED", msg, validatedArgs);
      }
    }

    this.emitToolStart(name);

    const timeoutMs = callOpts.timeoutMs ?? entry.info.timeoutMs;
    try {
      const rawResult = await this.executeWithControls(
        (handlerSignal) =>
          entry.definition.handler(validatedArgs, {
            toolName: name,
            auditId,
            signal: handlerSignal
          }),
        timeoutMs,
        callOpts.signal
      );

      const finalData = sanitizeOpts
        ? sanitizeAgentOutput(rawResult, sanitizeOpts)
        : rawResult;

      const durationMs = Date.now() - startedAt;
      this.recordAudit({
        id: auditId,
        toolName: name,
        status: "success",
        args: this.sanitizeForLog(validatedArgs),
        result: this.sanitizeForLog(finalData),
        durationMs,
        timestamp: startedAt,
        approvedBy,
        source
      });

      const result: AgentCallResult<T> = {
        ok: true,
        data: finalData as T,
        auditId,
        durationMs
      };
      this.emitToolResult(name, result as AgentCallResult<unknown>);
      return result;
    } catch (err) {
      if (err instanceof BridgeControlError) {
        return fail(err.auditStatus, err.code, err.message, validatedArgs, approvedBy);
      }
      const message = err instanceof Error ? err.message : String(err);
      return fail("error", "EXECUTION_ERROR", message, validatedArgs, approvedBy);
    }
  }

  private sanitizeForLog(value: unknown): unknown {
    const opts = resolveSanitizeOptions(undefined, this.options.sanitize);
    return opts ? sanitizeAgentOutput(value, opts) : value;
  }

  private sanitizeErrorMessage(
    message: string,
    opts: SanitizeOptions | null
  ): string {
    if (!opts) return message;
    const sanitized = sanitizeAgentOutput(message, opts);
    return typeof sanitized === "string" ? sanitized : String(sanitized);
  }

  private requestHumanApproval(
    info: RegisteredToolInfo,
    args: unknown,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.reject(
        new BridgeControlError("ABORTED", "aborted", "Approval aborted before prompt")
      );
    }

    const id = nextId("apr");
    const createdAt = Date.now();
    const timeoutMs = clampTimeoutMs(this.options.approvalTimeoutMs);
    const expiresAt = timeoutMs !== undefined ? createdAt + timeoutMs : undefined;

    const shownArgs = this.sanitizeForLog(args);
    const approval: PendingApproval = {
      id,
      toolName: info.name,
      description: info.description,
      args: shownArgs,
      ...(isSameJson(args, shownArgs) ? {} : { argsAltered: true }),
      destructive: info.destructive,
      confirmPolicy: info.confirm,
      createdAt,
      expiresAt
    };

    return new Promise<boolean>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = (): void => {
        this.pendingApprovals.delete(id);
        cleanup();
        this.notify();
        reject(
          new BridgeControlError(
            "ABORTED",
            "aborted",
            `Approval for "${info.name}" was aborted`
          )
        );
      };

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.pendingApprovals.delete(id);
          cleanup();
          this.notify();
          reject(
            new BridgeControlError(
              "APPROVAL_TIMEOUT",
              "timeout",
              `Approval timed out after ${timeoutMs}ms for "${info.name}"`
            )
          );
        }, timeoutMs);
      }

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingApprovals.set(id, {
        approval,
        resolve,
        reject,
        cleanup
      });
      this.notify();
    });
  }

  /**
   * Runs a tool handler with timeout / abort handling. The handler receives a
   * combined `AbortSignal` that fires when the caller's signal aborts OR the
   * timeout elapses, so cooperative handlers can stop in-flight work
   * (e.g. pass it to `fetch`).
   */
  private async executeWithControls<T>(
    run: (signal: AbortSignal | undefined) => Promise<T> | T,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw new BridgeControlError("ABORTED", "aborted", "Tool execution aborted");
    }

    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : undefined;
    const handlerSignal = controller?.signal ?? signal;
    const execution = Promise.resolve().then(() => run(handlerSignal));

    const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
    if (effectiveTimeoutMs === undefined && !signal) {
      return execution;
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const error = new BridgeControlError("ABORTED", "aborted", "Tool execution aborted");
        controller?.abort(signal?.reason ?? error);
        reject(error);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (effectiveTimeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const error = new BridgeControlError(
            "EXECUTION_TIMEOUT",
            "timeout",
            `Tool execution timed out after ${effectiveTimeoutMs}ms`
          );
          controller?.abort(error);
          reject(error);
        }, effectiveTimeoutMs);
      }

      execution.then(
        (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  private recordAudit(entry: AgentAuditEntry): void {
    this.auditLog = [...this.auditLog, entry];
    if (this.auditLog.length > this.options.maxAuditEntries) {
      this.auditLog = this.auditLog.slice(
        this.auditLog.length - this.options.maxAuditEntries
      );
    }
    this.notify();
  }

  /**
   * Approves a pending human-in-the-loop confirmation request by ID.
   */
  approve(id: string): boolean {
    const pending = this.pendingApprovals.get(id);
    if (!pending) return false;
    this.pendingApprovals.delete(id);
    pending.cleanup();
    this.notify();
    pending.resolve(true);
    return true;
  }

  /**
   * Rejects a pending human-in-the-loop confirmation request by ID.
   */
  reject(id: string, reason = "Rejected by user"): boolean {
    const pending = this.pendingApprovals.get(id);
    if (!pending) return false;
    this.pendingApprovals.delete(id);
    pending.cleanup();
    this.notify();
    pending.reject(new BridgeControlError("APPROVAL_REJECTED", "rejected", reason));
    return true;
  }

  /**
   * Lists currently pending human confirmation requests.
   */
  getPendingApprovals(): PendingApproval[] {
    return this.snapshot.pendingApprovals;
  }

  /**
   * Returns the structured audit log of tool invocation attempts, optionally filtered
   * by `toolName`, `status`, `source`, `since`, or `limit`.
   * Returns `this.snapshot.auditLog` unchanged when `filter` is omitted.
   */
  getAuditLog(filter?: AuditLogFilter): AgentAuditEntry[] {
    if (!filter) {
      return this.snapshot.auditLog;
    }

    let entries = this.snapshot.auditLog;
    const { toolName, status, source, since, limit } = filter;

    if (
      toolName !== undefined ||
      status !== undefined ||
      source !== undefined ||
      since !== undefined
    ) {
      entries = entries.filter((entry) => {
        if (toolName !== undefined && entry.toolName !== toolName) return false;
        if (status !== undefined && entry.status !== status) return false;
        if (source !== undefined && entry.source !== source) return false;
        if (since !== undefined && entry.timestamp < since) return false;
        return true;
      });
    }

    if (limit !== undefined) {
      if (limit <= 0 || Number.isNaN(limit)) {
        return [];
      }
      if (!Number.isFinite(limit)) {
        return entries;
      }
      const count = Math.floor(limit);
      return count >= entries.length ? entries : entries.slice(-count);
    }

    return entries;
  }

  /**
   * Clears all recorded audit log entries.
   */
  clearAuditLog(): void {
    if (this.auditLog.length === 0) return;
    this.auditLog = [];
    this.notify();
  }

  /**
   * Sets or updates a read-only application context key and ensures the
   * `get_page_context` tool is registered so agents can inspect live state.
   */
  setContext(key: string, value: unknown, description?: string): void {
    this.contexts.set(key, {
      key,
      value,
      description,
      updatedAt: Date.now()
    });
    this.syncContextTool();
    this.notify();
  }

  /**
   * Removes a read-only context key and unregisters `get_page_context` if empty.
   */
  removeContext(key: string): void {
    if (!this.contexts.has(key)) return;
    this.contexts.delete(key);
    this.syncContextTool();
    this.notify();
  }

  /**
   * Returns a map of all active read-only context entries.
   */
  getContext(): Record<string, AgentContextEntry> {
    return this.snapshot.context;
  }

  private getSanitizedContext(): Record<string, AgentContextEntry> {
    const sanitizeOpts = resolveSanitizeOptions(undefined, this.options.sanitize);
    if (!sanitizeOpts) {
      return this.getContext();
    }
    const out: Record<string, AgentContextEntry> = {};
    for (const [key, entry] of this.contexts.entries()) {
      const sanitizedEntry: AgentContextEntry = {
        key: entry.key,
        value: sanitizeAgentOutput(entry.value, sanitizeOpts),
        ...(entry.description !== undefined
          ? { description: this.sanitizeErrorMessage(entry.description, sanitizeOpts) }
          : {}),
        updatedAt: entry.updatedAt
      };
      setOwnProperty(out, key, sanitizedEntry);
    }
    return out;
  }

  /**
   * Lists active page context entries as standard MCP resource descriptors
   * using `dom2mcp://context/<encoded-key>` URIs (`application/json`).
   */
  listResources(): McpResourceDescriptor[] {
    const sanitizeOpts = resolveSanitizeOptions(undefined, this.options.sanitize);
    return Array.from(this.contexts.values(), (entry) => ({
      uri: `${CONTEXT_RESOURCE_PREFIX}${encodeURIComponent(entry.key)}`,
      name: entry.key,
      ...(entry.description !== undefined
        ? { description: this.sanitizeErrorMessage(entry.description, sanitizeOpts) }
        : {}),
      mimeType: "application/json" as const
    }));
  }

  /**
   * Reads a single sanitized page context entry by MCP resource URI
   * (`dom2mcp://context/<encoded-key>`). Returns `null` for unknown or invalid URIs.
   */
  readResource(uri: string): McpResourceContent | null {
    if (typeof uri !== "string" || !uri.startsWith(CONTEXT_RESOURCE_PREFIX)) {
      return null;
    }
    const encodedKey = uri.slice(CONTEXT_RESOURCE_PREFIX.length);
    if (!encodedKey) {
      return null;
    }
    let key: string;
    try {
      key = decodeURIComponent(encodedKey);
    } catch {
      return null;
    }
    const entry = this.contexts.get(key);
    if (!entry) {
      return null;
    }
    const safeValue = this.sanitizeForLog(entry.value);
    let text: string;
    try {
      text = JSON.stringify(safeValue === undefined ? null : safeValue, null, 2);
    } catch {
      text = JSON.stringify(String(safeValue));
    }
    return {
      uri: `${CONTEXT_RESOURCE_PREFIX}${encodeURIComponent(entry.key)}`,
      mimeType: "application/json",
      text
    };
  }

  private isContextToolRegistered(): boolean {
    const current = this.tools.get(this.options.contextToolName);
    return (
      this.contextToolToken !== null &&
      current !== undefined &&
      current.token === this.contextToolToken
    );
  }

  private syncContextTool(): void {
    const toolName = this.options.contextToolName;
    // Derive registration state from the live registry rather than a sticky flag so
    // the context tool is restored after a manual `unregisterTool()` or an override.
    const registered = this.isContextToolRegistered();
    if (this.contexts.size > 0 && !registered) {
      this.registerTool({
        name: toolName,
        description:
          "Read-only snapshot of the current page/application context (e.g. cart, user role, active filters).",
        inputSchema: {
          type: "object",
          properties: {
            key: {
              type: "string",
              description: "Optional specific context key to read"
            }
          }
        },
        confirm: "never",
        destructive: false,
        readOnlyHint: true,
        handler: (args: { key?: string }) => {
          if (args && typeof args.key === "string" && args.key.length > 0) {
            const entry = this.contexts.get(args.key);
            if (!entry) return {};
            const single: Record<string, unknown> = {};
            setOwnProperty(single, args.key, entry.value);
            return single;
          }
          const result: Record<string, unknown> = {};
          for (const [k, v] of this.contexts.entries()) {
            setOwnProperty(result, k, v.value);
          }
          return result;
        }
      });
      this.contextToolToken = this.tools.get(toolName)?.token ?? null;
    } else if (this.contexts.size === 0) {
      if (registered) {
        this.unregisterTool(toolName);
      }
      this.contextToolToken = null;
    }
  }

  /**
   * Generates declarative Chrome WebMCP `<form>` attributes alongside a universal
   * `data-agent-action` fallback attribute.
   */
  getFormAttributes(
    name: string,
    description: string,
    options?: { toolautosubmit?: boolean }
  ): FormToolAttributes {
    return {
      toolname: name,
      tooldescription: description,
      ...(options?.toolautosubmit ? { toolautosubmit: "" as const } : {}),
      "data-agent-action": name
    };
  }

  /**
   * Unmounts native/global hooks, clears all tools/contexts/rate-limit buckets,
   * and rejects pending approvals.
   */
  destroy(): void {
    this.unmount();
    this.tools.clear();
    this.contexts.clear();
    this.callTimestamps.clear();
    this.pendingReadyPromises.clear();
    this.toolResultListeners.clear();
    this.toolStartListeners.clear();
    this.contextToolToken = null;
    this.notify();
  }
}

function createCombinedSignal(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const noop = () => undefined;
  if (!a) return { signal: b, cleanup: noop };
  if (!b) return { signal: a, cleanup: noop };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([a, b]), cleanup: noop };
  }
  if (a.aborted) return { signal: a, cleanup: noop };
  if (b.aborted) return { signal: b, cleanup: noop };
  if (typeof AbortController === "undefined") return { signal: b, cleanup: noop };
  const controller = new AbortController();
  const onAbortA = (): void => controller.abort(a.reason);
  const onAbortB = (): void => controller.abort(b.reason);
  a.addEventListener("abort", onAbortA, { once: true });
  b.addEventListener("abort", onAbortB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener("abort", onAbortA);
      b.removeEventListener("abort", onAbortB);
    }
  };
}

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
    if (excludeSet && excludeSet.has(tool.name)) return false;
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
        ? wrapSchema(tool.inputSchema)
        : (tool.inputSchema as unknown as TSchema),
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

/**
 * Creates a new `AgentBridge` instance.
 */
export function createAgentBridge(options?: AgentBridgeOptions): AgentBridge {
  return new AgentBridge(options);
}

let defaultBridgeInstance: AgentBridge | null = null;

/**
 * Returns the shared default `AgentBridge` singleton (lazily initialized, SSR-safe).
 */
export function getDefaultBridge(): AgentBridge {
  if (!defaultBridgeInstance) {
    defaultBridgeInstance = new AgentBridge();
  }
  return defaultBridgeInstance;
}
