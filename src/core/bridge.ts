import { sanitizeAgentOutput } from "./sanitize";
import { toJsonSchema, validateArgs } from "./schema";
import type {
  AgentAuditEntry,
  AgentAuditStatus,
  AgentBridgeOptions,
  AgentBridgeSnapshot,
  AgentCallOptions,
  AgentCallResult,
  AgentCallSource,
  AgentContextEntry,
  AgentToolDefinition,
  ConfirmPolicy,
  FormToolAttributes,
  NativeModelContext,
  PendingApproval,
  RegisteredToolInfo,
  SanitizeOptions,
  WebMcpSupportInfo
} from "../types";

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
  getPendingApprovals: () => PendingApproval[];
  approve: (id: string) => boolean;
  reject: (id: string, reason?: string) => boolean;
  getAuditLog: () => AgentAuditEntry[];
  detectWebMcpSupport: () => WebMcpSupportInfo;
  bridge: AgentBridge;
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

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

function getNativeModelContext(): NativeModelContext | undefined {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return undefined;
  }
  const nav = navigator as Navigator & { modelContext?: NativeModelContext };
  if (nav.modelContext && typeof nav.modelContext === "object") {
    return nav.modelContext;
  }
  return undefined;
}

/**
 * Inspects the runtime environment for native Chrome WebMCP (`navigator.modelContext`) support.
 * Safe to call during SSR (`typeof window === "undefined"`).
 */
export function detectWebMcpSupport(): WebMcpSupportInfo {
  if (typeof window === "undefined") {
    return {
      supported: false,
      environment: "ssr",
      hasNavigator: false,
      hasModelContext: false,
      hasRegisterTool: false,
      hasUnregisterTool: false,
      hasProvideContext: false
    };
  }

  const hasNavigator = typeof navigator !== "undefined";
  const mc = getNativeModelContext();
  const hasModelContext = Boolean(mc);
  const hasRegisterTool = typeof mc?.registerTool === "function";
  const hasUnregisterTool = typeof mc?.unregisterTool === "function";
  const hasProvideContext = typeof mc?.provideContext === "function";

  return {
    supported: hasModelContext && hasRegisterTool,
    environment: "browser",
    hasNavigator,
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

/**
 * Core WebMCP + fallback agent bridge managing tool registration, schema validation,
 * human-in-the-loop approvals, rate limiting, output sanitization, live page context,
 * and structured audit logging.
 */
export class AgentBridge {
  private readonly options: Required<
    Pick<
      AgentBridgeOptions,
      "defaultConfirm" | "approvalTimeoutMs" | "maxAuditEntries" | "exposeGlobal" | "contextToolName"
    >
  > &
    Pick<AgentBridgeOptions, "defaultMaxCallsPerMinute" | "sanitize">;

  private readonly tools = new Map<string, InternalToolEntry>();
  private readonly contexts = new Map<string, AgentContextEntry>();
  private readonly pendingApprovals = new Map<string, InternalPendingEntry>();
  private readonly callTimestamps = new Map<string, number[]>();
  private readonly listeners = new Set<() => void>();
  private auditLog: AgentAuditEntry[] = [];
  private snapshot: AgentBridgeSnapshot;
  private globalBinding: Dom2McpWindowGlobal | null = null;
  private contextToolRegistered = false;

  constructor(options: AgentBridgeOptions = {}) {
    this.options = {
      defaultConfirm: options.defaultConfirm ?? "destructive",
      approvalTimeoutMs: options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      maxAuditEntries: options.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES,
      exposeGlobal: options.exposeGlobal ?? true,
      contextToolName: options.contextToolName ?? DEFAULT_CONTEXT_TOOL_NAME,
      defaultMaxCallsPerMinute: options.defaultMaxCallsPerMinute,
      sanitize: options.sanitize ?? true
    };

    this.snapshot = this.buildSnapshot();

    if (this.options.exposeGlobal && typeof window !== "undefined") {
      this.attachGlobal();
    }
  }

  private attachGlobal(): void {
    const binding: Dom2McpWindowGlobal = {
      version: "0.1.0",
      listTools: () => this.listTools(),
      callTool: (name, args, opts) => this.callTool(name, args, opts),
      getContext: () => this.getContext(),
      getPendingApprovals: () => this.getPendingApprovals(),
      approve: (id) => this.approve(id),
      reject: (id, reason) => this.reject(id, reason),
      getAuditLog: () => this.getAuditLog(),
      detectWebMcpSupport: () => detectWebMcpSupport(),
      bridge: this
    };
    this.globalBinding = binding;
    window.__DOM2MCP__ = binding;
  }

  private buildSnapshot(): AgentBridgeSnapshot {
    const contextObj: Record<string, AgentContextEntry> = {};
    for (const [key, entry] of this.contexts.entries()) {
      contextObj[key] = entry;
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
   * Registers a tool on both native Chrome WebMCP (`navigator.modelContext.registerTool`)
   * and the universal fallback registry. Returns an idempotent `unregister()` cleanup function.
   */
  registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
    definition: AgentToolDefinition<TArgs, TResult>
  ): () => void {
    if (!definition.name || typeof definition.name !== "string") {
      throw new Error("dom2mcp: tool name must be a non-empty string");
    }
    if (typeof definition.handler !== "function") {
      throw new Error(`dom2mcp: tool "${definition.name}" requires a handler function`);
    }

    if (this.tools.has(definition.name)) {
      this.unregisterNativeTool(definition.name);
    }

    const token = Symbol(definition.name);
    const inputSchema = toJsonSchema(definition.inputSchema);
    const confirm: ConfirmPolicy = definition.confirm ?? this.options.defaultConfirm;
    const destructive = Boolean(definition.destructive);
    const readOnlyHint = Boolean(definition.readOnlyHint);

    const info: RegisteredToolInfo = {
      name: definition.name,
      description: definition.description,
      inputSchema,
      confirm,
      destructive,
      readOnlyHint,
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

  private registerNativeTool(info: RegisteredToolInfo): void {
    const mc = getNativeModelContext();
    if (!mc || typeof mc.registerTool !== "function") return;

    try {
      mc.registerTool({
        name: info.name,
        description: info.description,
        inputSchema: info.inputSchema,
        annotations: {
          readOnlyHint: info.readOnlyHint
        },
        execute: async (args: Record<string, unknown>) => {
          const result = await this.callTool(info.name, args, { source: "webmcp" });
          if (!result.ok) {
            throw new Error(result.error ?? "Tool execution failed");
          }
          const text =
            typeof result.data === "string"
              ? result.data
              : JSON.stringify(result.data ?? null);
          return {
            content: [{ type: "text", text }]
          };
        }
      });
    } catch {
      // Never allow experimental browser API errors to break fallback registration.
    }
  }

  private unregisterNativeTool(name: string): void {
    const mc = getNativeModelContext();
    if (!mc || typeof mc.unregisterTool !== "function") return;
    try {
      mc.unregisterTool(name);
    } catch {
      // Ignore native teardown failures
    }
  }

  /**
   * Unregisters a tool from both the fallback registry and `navigator.modelContext`.
   */
  unregisterTool(name: string): void {
    if (!this.tools.has(name)) return;
    this.tools.delete(name);
    this.unregisterNativeTool(name);
    this.notify();
  }

  /**
   * Returns metadata and JSON schemas for all currently registered tools.
   */
  listTools(): RegisteredToolInfo[] {
    return this.snapshot.tools;
  }

  /**
   * Executes a registered tool with rate limiting, schema validation,
   * optional human confirmation, timeout/abort handling, output sanitization,
   * and structured audit logging.
   */
  async callTool<T = unknown>(
    name: string,
    rawArgs: unknown = {},
    callOpts: AgentCallOptions = {}
  ): Promise<AgentCallResult<T>> {
    const startedAt = Date.now();
    const auditId = nextId("call");
    const source: AgentCallSource = callOpts.source ?? "bridge";

    const fail = (
      status: AgentAuditStatus,
      code: string,
      message: string,
      argsForLog: unknown = rawArgs,
      approvedBy?: "auto" | "human"
    ): AgentCallResult<T> => {
      const durationMs = Date.now() - startedAt;
      this.recordAudit({
        id: auditId,
        toolName: name,
        status,
        code,
        args: this.sanitizeForLog(argsForLog),
        error: message,
        durationMs,
        timestamp: startedAt,
        approvedBy,
        source
      });
      return {
        ok: false,
        error: message,
        code,
        auditId,
        durationMs
      };
    };

    const entry = this.tools.get(name);
    if (!entry) {
      return fail("error", "TOOL_NOT_FOUND", `Tool "${name}" is not registered`);
    }

    if (callOpts.signal?.aborted) {
      return fail("aborted", "ABORTED", `Tool "${name}" call was aborted before start`);
    }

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
          `Rate limit exceeded for "${name}" (${rateLimit} calls/min)`
        );
      }
      recent.push(now);
      this.callTimestamps.set(name, recent);
    }

    const validation = await validateArgs(entry.definition.inputSchema, rawArgs);
    if (!validation.success) {
      return fail("validation_error", "VALIDATION_ERROR", validation.error);
    }

    const validatedArgs = validation.data;
    const needsConfirm =
      entry.info.confirm === "always" ||
      (entry.info.confirm === "destructive" && entry.info.destructive);

    let approvedBy: "auto" | "human" = "auto";
    if (needsConfirm) {
      try {
        await this.requestHumanApproval(entry.info, validatedArgs, callOpts.signal);
        approvedBy = "human";
      } catch (err) {
        if (err instanceof BridgeControlError) {
          return fail(err.auditStatus, err.code, err.message, validatedArgs);
        }
        const msg = err instanceof Error ? err.message : "Approval failed";
        return fail("rejected", "APPROVAL_REJECTED", msg, validatedArgs);
      }
    }

    const timeoutMs = callOpts.timeoutMs ?? entry.info.timeoutMs;
    try {
      const rawResult = await this.executeWithControls(
        () =>
          entry.definition.handler(validatedArgs, {
            toolName: name,
            auditId,
            signal: callOpts.signal
          }),
        timeoutMs,
        callOpts.signal
      );

      const sanitizeOpts = resolveSanitizeOptions(
        entry.definition.sanitizeOutput,
        this.options.sanitize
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

      return {
        ok: true,
        data: finalData as T,
        auditId,
        durationMs
      };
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
    const timeoutMs = this.options.approvalTimeoutMs;
    const expiresAt = timeoutMs > 0 ? createdAt + timeoutMs : undefined;

    const approval: PendingApproval = {
      id,
      toolName: info.name,
      description: info.description,
      args: this.sanitizeForLog(args),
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

      if (timeoutMs > 0) {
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

  private async executeWithControls<T>(
    run: () => Promise<T> | T,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw new BridgeControlError("ABORTED", "aborted", "Tool execution aborted");
    }

    const execution = Promise.resolve().then(run);

    if ((!timeoutMs || timeoutMs <= 0) && !signal) {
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
        reject(new BridgeControlError("ABORTED", "aborted", "Tool execution aborted"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new BridgeControlError(
              "EXECUTION_TIMEOUT",
              "timeout",
              `Tool execution timed out after ${timeoutMs}ms`
            )
          );
        }, timeoutMs);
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
   * Returns the structured audit log of tool invocation attempts.
   */
  getAuditLog(): AgentAuditEntry[] {
    return this.snapshot.auditLog;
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

  private syncContextTool(): void {
    const toolName = this.options.contextToolName;
    if (this.contexts.size > 0 && !this.contextToolRegistered) {
      this.contextToolRegistered = true;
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
            return entry ? { [args.key]: entry.value } : {};
          }
          const result: Record<string, unknown> = {};
          for (const [k, v] of this.contexts.entries()) {
            result[k] = v.value;
          }
          return result;
        }
      });
    } else if (this.contexts.size === 0 && this.contextToolRegistered) {
      this.contextToolRegistered = false;
      this.unregisterTool(toolName);
    }
  }

  /**
   * Generates declarative Chrome WebMCP `<form>` attributes alongside a universal
   * `data-agent-action` fallback attribute.
   */
  getFormAttributes(name: string, description: string): FormToolAttributes {
    return {
      toolname: name,
      tooldescription: description,
      "data-agent-action": name
    };
  }

  /**
   * Unregisters all tools, rejects pending approvals, and detaches `window.__DOM2MCP__`.
   */
  destroy(): void {
    for (const [id, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      pending.cleanup();
      pending.reject(
        new BridgeControlError("BRIDGE_DESTROYED", "aborted", "AgentBridge was destroyed")
      );
    }

    for (const name of Array.from(this.tools.keys())) {
      this.unregisterNativeTool(name);
    }
    this.tools.clear();
    this.contexts.clear();
    this.callTimestamps.clear();
    this.contextToolRegistered = false;

    if (
      typeof window !== "undefined" &&
      this.globalBinding &&
      window.__DOM2MCP__ === this.globalBinding
    ) {
      delete window.__DOM2MCP__;
    }

    this.notify();
  }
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
