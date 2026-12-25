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
  FormToolAttributes,
  McpResourceContent,
  McpResourceDescriptor,
  PendingApproval,
  RegisteredToolInfo,
  SanitizeOptions
} from "../../types";
import type {
  AnthropicExportedTool,
  McpExportedTool,
  OpenAiExportedTool,
  ToolExportFormat,
  VercelAiExportedTool
} from "../export";
import { exportToolsForProvider } from "../export";
import { sanitizeAgentOutput, sanitizeArgsForPrompt } from "../sanitize";
import { toJsonSchema, validateArgs, warnRejectedSchemaPatterns } from "../schema";
import { setOwnProperty } from "../shared/objects";
import { ApprovalQueue } from "./approval-queue";
import { frozenCopy, snapshotArgs, toJsonValue } from "./args";
import { AuditLog, filterAuditEntries } from "./audit-log";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_CONTEXT_TOOL_NAME,
  DEFAULT_MAX_AUDIT_ENTRIES,
  DOM2MCP_VERSION,
  TOOL_NAME_RE
} from "./constants";
import { ContextStore } from "./context-store";
import { BridgeControlError } from "./errors";
import { executeWithControls } from "./execute";
import { nextId } from "./ids";
import { detectWebMcpSupport } from "./native-context";
import { NativeRegistrar } from "./native-registrar";
import { RateLimiter } from "./rate-limiter";
import { clampTimeoutMs } from "./signals";
import type { Dom2McpWindowGlobal, GlobalBindingOwner } from "./window-global";
import { attachGlobal, detachGlobal } from "./window-global";

/** One `registerTool()` call. Its identity distinguishes registrations that share a name. */
interface InternalToolEntry {
  /** The cleanup function returned to the caller; also its handle for `callRegistration`. */
  unregister: () => void;
  definition: AgentToolDefinition<unknown, unknown>;
  /** Deeply frozen: `listTools()` hands it to any script, and calls read the policy from it. */
  info: RegisteredToolInfo;
  /** Who registered it: re-registering for the same owner continues the earlier registration. */
  owner: object;
  /** Argument names that prompts and the audit log never show. */
  hiddenArgs: readonly string[];
}

/** @internal Used by the package's own integrations. */
export interface RegisterToolInternals {
  owner?: object;
  hiddenArgs?: readonly string[];
}

/**
 * The policy to apply. Plain JavaScript can pass anything (`confirm: true`), and a value that
 * matches no policy must not turn approval off.
 */
function toConfirmPolicy(value: unknown, option: string): ConfirmPolicy {
  if (value === "never" || value === "destructive" || value === "always") return value;
  if (value === false) return "never";
  console.warn(
    `[dom2mcp] ${option} must be "never", "destructive" or "always", got ${String(value)}. Using "always".`
  );
  return "always";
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
  const merged: SanitizeOptions = { ...base, ...override };
  // A tool adds names to the app's list; replacing it would reveal what the app wanted hidden.
  const redactKeys = [...(base.redactKeys ?? []), ...(override.redactKeys ?? [])];
  if (redactKeys.length > 0) merged.redactKeys = redactKeys;
  return merged;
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

/** Call sources that reach the bridge through `window.__DOM2MCP__`; anything else is untrue there. */
const FACADE_SOURCES: ReadonlySet<unknown> = new Set(["webmcp", "playwright", "mcp-cli"]);

/** Runs one listener; an error in it must not change the outcome of a tool call. */
function runListener(listener: () => void): void {
  try {
    listener();
  } catch (error) {
    if (typeof console !== "undefined" && typeof console.error === "function") {
      console.error("[dom2mcp] A bridge listener threw:", error);
    }
  }
}

function trySanitize(value: unknown, options: SanitizeOptions): unknown {
  try {
    return sanitizeAgentOutput(value, options);
  } catch {
    return UNREADABLE;
  }
}

/** Sanitizes a value together with its name, so `sessionToken: "opaque"` is redacted by its key. */
function sanitizeNamed(key: string, value: unknown, options: SanitizeOptions): unknown {
  const wrapped: Record<string, unknown> = {};
  setOwnProperty(wrapped, key, value);
  const safe = trySanitize(wrapped, options);
  return typeof safe === "object" && safe !== null ? Object.values(safe)[0] : safe;
}

/** Longest tool name kept in the audit log: unknown names come from the agent. */
const MAX_LOGGED_NAME = 128;

/** Stands in for a result that cannot be read (e.g. a throwing getter) after the tool ran. */
const UNREADABLE = "[UNREADABLE]";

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

  /** The registration agents see for each name. */
  private readonly tools = new Map<string, InternalToolEntry>();
  /** Older registrations of the same name, restored when the newer one goes away. */
  private readonly shadowed = new Map<string, InternalToolEntry[]>();
  /** Unregistered in this tick; a re-registration in the same tick keeps their approvals. */
  private readonly orphaned = new Set<InternalToolEntry>();
  private readonly contexts = new ContextStore();
  private readonly approvals = new ApprovalQueue(() => this.notify());
  private readonly rateLimiter = new RateLimiter();
  private readonly auditLog: AuditLog;
  private readonly native: NativeRegistrar;
  private readonly listeners = new Set<() => void>();
  private readonly toolResultListeners = new Map<
    string,
    Set<(result: AgentCallResult<unknown>, registration: () => void) => void>
  >();
  private readonly toolStartListeners = new Set<(toolName: string) => void>();
  private readonly pendingReadyPromises = new Set<Promise<unknown>>();
  private snapshot: AgentBridgeSnapshot;
  private globalOwner: GlobalBindingOwner | null = null;
  private unregisterContextTool: (() => void) | null = null;
  private mounted = false;

  constructor(options: AgentBridgeOptions = {}) {
    const contextToolName = options.contextToolName ?? DEFAULT_CONTEXT_TOOL_NAME;
    if (!TOOL_NAME_RE.test(contextToolName)) {
      throw new Error(
        `dom2mcp: contextToolName "${contextToolName}" must match /^[a-zA-Z0-9._-]{1,128}$/`
      );
    }

    this.options = {
      defaultConfirm: toConfirmPolicy(options.defaultConfirm ?? "destructive", "defaultConfirm"),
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

    this.auditLog = new AuditLog(this.options.maxAuditEntries);
    this.native = new NativeRegistrar({
      listTools: () => Array.from(this.tools.values(), (entry) => entry.info),
      callTool: (name, args, callOptions) => this.callFromPage(name, args, callOptions),
      onError: options.onNativeError
    });
    this.snapshot = this.buildSnapshot();

    if (this.options.autoMount) {
      this.mount();
    }
  }

  /**
   * Attaches `window.__DOM2MCP__` (respecting existing owners and privilege isolation)
   * and ensures registered tools are synced to native WebMCP `modelContext`.
   * Safe to call repeatedly across React `<StrictMode>` remounts.
   */
  mount(): void {
    this.mounted = true;
    if (this.options.exposeGlobal && typeof window !== "undefined") {
      this.globalOwner ??= { binding: this.createGlobalBinding() };
      attachGlobal(this.globalOwner);
    }
    this.native.registerMissing();
    this.notify();
  }

  /**
   * Detaches `window.__DOM2MCP__` (if this bridge owns it), cancels pending
   * approvals, and removes native `modelContext` registrations without wiping
   * tool definitions so a subsequent `mount()` (e.g. React `<StrictMode>`) restores cleanly.
   */
  unmount(): void {
    this.mounted = false;
    this.approvals.rejectAll(
      () => new BridgeControlError("BRIDGE_UNMOUNTED", "aborted", "AgentBridge was unmounted")
    );
    this.native.unregisterAll();
    if (this.globalOwner) detachGlobal(this.globalOwner);
    this.notify();
  }

  private createGlobalBinding(): Dom2McpWindowGlobal {
    const binding: Dom2McpWindowGlobal = {
      version: DOM2MCP_VERSION,
      listTools: () => [...this.listTools()],
      callTool: (name, args, opts) =>
        this.callFromPage(name, args, {
          ...opts,
          source: FACADE_SOURCES.has(opts?.source) ? opts?.source : "bridge"
        }),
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

  private buildSnapshot(): AgentBridgeSnapshot {
    return {
      tools: Array.from(this.tools.values(), (entry) => entry.info),
      pendingApprovals: this.approvals.list(),
      auditLog: this.auditLog.list(),
      context: this.contexts.toRecord(),
      webMcp: detectWebMcpSupport()
    };
  }

  private notify(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      runListener(listener);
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
    listener: (result: AgentCallResult<unknown>, registration: () => void) => void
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
      runListener(() => listener(toolName));
    }
  }

  private emitToolResult(entry: InternalToolEntry, result: AgentCallResult<unknown>): void {
    const set = this.toolResultListeners.get(entry.info.name);
    if (!set) return;
    for (const listener of set) {
      runListener(() => listener(result, entry.unregister));
    }
  }

  /**
   * Registers a tool on both native Chrome WebMCP (`document.modelContext` / `navigator.modelContext`)
   * and the universal fallback registry. Returns an idempotent `unregister()` cleanup function.
   *
   * Registering a name again shadows the earlier registration: agents get the newest one, and the
   * earlier one is restored when the newest is unregistered.
   */
  registerTool<TArgs = Record<string, unknown>, TResult = unknown>(
    definition: AgentToolDefinition<TArgs, TResult>,
    /** @internal */
    { owner = definition.handler, hiddenArgs = [] }: RegisterToolInternals = {}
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

    warnRejectedSchemaPatterns(definition.name, definition.inputSchema);
    const inputSchema = toJsonSchema(definition.inputSchema);
    const outputSchema = definition.outputSchema
      ? toJsonSchema(definition.outputSchema)
      : undefined;
    const confirm = toConfirmPolicy(
      definition.confirm ?? this.options.defaultConfirm,
      `confirm of tool "${definition.name}"`
    );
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
    const entry: InternalToolEntry = {
      unregister: () => this.removeEntry(entry),
      definition: typedDef,
      info: frozenCopy(info),
      owner,
      hiddenArgs
    };

    const previous = this.tools.get(info.name);
    if (previous) {
      this.native.unregister(info.name, { syncList: false });
      const older = this.shadowed.get(info.name) ?? [];
      older.push(previous);
      this.shadowed.set(info.name, older);
    }
    for (const orphan of this.orphaned) {
      if (orphan.info.name === info.name && orphan.owner === owner) this.orphaned.delete(orphan);
    }
    this.activate(entry);
    this.notify();
    return entry.unregister;
  }

  /** Whether `entry`, or a later registration by the same owner, is still there. */
  private isRegistered(entry: InternalToolEntry): boolean {
    const { name } = entry.info;
    return [this.tools.get(name), ...(this.shadowed.get(name) ?? [])].some(
      (other) => other?.owner === entry.owner
    );
  }

  private activate(entry: InternalToolEntry): void {
    this.tools.set(entry.info.name, entry);
    // Before `mount()` (or after `unmount()`) nothing is native; `mount()` catches up.
    if (this.mounted) this.native.register(entry.info);
  }

  private removeEntry(entry: InternalToolEntry): void {
    const { name } = entry.info;
    const older = this.shadowed.get(name);
    if (this.tools.get(name) === entry) {
      const restored = older?.pop();
      this.tools.delete(name);
      this.native.unregister(name, { syncList: !restored });
      if (restored) this.activate(restored);
    } else {
      const index = older?.indexOf(entry) ?? -1;
      if (index < 0) return; // already unregistered
      older?.splice(index, 1);
    }
    if (older?.length === 0) this.shadowed.delete(name);
    this.dropApprovals(entry);
    this.notify();
  }

  /**
   * Nobody may approve a call of a tool that no longer exists. Waits one microtask, because a
   * React effect that re-runs unregisters and registers the same tool right after each other.
   */
  private dropApprovals(entry: InternalToolEntry): void {
    this.orphaned.add(entry);
    queueMicrotask(() => {
      if (!this.orphaned.delete(entry)) return;
      this.approvals.rejectOwnedBy(
        entry,
        () =>
          new BridgeControlError(
            "TOOL_UNREGISTERED",
            "aborted",
            `Tool "${entry.info.name}" was unregistered while waiting for approval`
          )
      );
    });
  }

  /**
   * Unregisters a tool (every registration of that name) from both the fallback registry and
   * native WebMCP `modelContext`.
   */
  unregisterTool(name: string): void {
    const current = this.tools.get(name);
    if (!current) return;
    const removed = [current, ...(this.shadowed.get(name) ?? [])];
    this.shadowed.delete(name);
    this.tools.delete(name);
    this.native.unregister(name);
    for (const entry of removed) this.dropApprovals(entry);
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

    this.native.waitForToolsUntil(promise);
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
  ): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[] | VercelAiExportedTool[];
  exportTools(
    format: ToolExportFormat
  ): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[] | VercelAiExportedTool[] {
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
  callTool<T = unknown>(
    name: string,
    rawArgs: unknown = {},
    callOpts: AgentCallOptions = {}
  ): Promise<AgentCallResult<T>> {
    return this.runTool<T>(name, this.tools.get(name), rawArgs, callOpts);
  }

  /**
   * Like `callTool()`, for one specific registration: `unregister` is what `registerTool()`
   * returned. Components that share a tool name use it to run their own handler.
   * @internal
   */
  callRegistration<T = unknown>(
    name: string,
    unregister: () => void,
    rawArgs: unknown = {},
    callOpts: AgentCallOptions = {}
  ): Promise<AgentCallResult<T>> {
    const candidates = [this.tools.get(name), ...(this.shadowed.get(name) ?? [])];
    const entry = candidates.find((candidate) => candidate?.unregister === unregister);
    return this.runTool<T>(name, entry, rawArgs, callOpts);
  }

  /** A call from the browser's agent or another script: its arguments are reduced to JSON. */
  private callFromPage<T>(
    name: string,
    rawArgs: unknown = {},
    callOpts: AgentCallOptions = {}
  ): Promise<AgentCallResult<T>> {
    return this.runTool<T>(name, this.tools.get(name), rawArgs, callOpts, toJsonValue);
  }

  private async runTool<T>(
    name: string,
    entry: InternalToolEntry | undefined,
    callerArgs: unknown,
    callOpts: AgentCallOptions,
    copyArgs: (args: unknown) => unknown = snapshotArgs
  ): Promise<AgentCallResult<T>> {
    // Read once: the caller keeps this object and may change it while the call waits.
    const { signal: callSignal, client, timeoutMs: callTimeoutMs } = callOpts;
    let rawArgs: unknown;
    const startedAt = Date.now();
    const auditId = nextId("call");
    const source: AgentCallSource = callOpts.source ?? "bridge";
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
        toolName: String(name).slice(0, MAX_LOGGED_NAME),
        status,
        code,
        args: this.sanitizeForLog(argsForLog, entry),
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
      if (entry) this.emitToolResult(entry, result as AgentCallResult<unknown>);
      return result;
    };

    let argsProblem: string | undefined;
    try {
      rawArgs = copyArgs(callerArgs);
    } catch (err) {
      argsProblem = err instanceof RangeError ? "too large or nested too deeply" : "not valid JSON";
    }
    if (!entry) {
      return fail("error", "TOOL_NOT_FOUND", `Tool "${name}" is not registered`);
    }
    if (argsProblem) {
      return fail("validation_error", "VALIDATION_ERROR", `args: ${argsProblem}`);
    }

    if (callSignal?.aborted) {
      return fail("aborted", "ABORTED", `Tool "${name}" call was aborted before start`);
    }

    const validation = await validateArgs(entry.definition.inputSchema, rawArgs);
    if (!validation.success) {
      return fail("validation_error", "VALIDATION_ERROR", validation.error);
    }

    const validatedArgs = validation.data;

    const unregistered = (): AgentCallResult<T> | undefined =>
      this.isRegistered(entry)
        ? undefined
        : fail("aborted", "TOOL_UNREGISTERED", `Tool "${name}" was unregistered`, validatedArgs);
    const goneWhileValidating = unregistered();
    if (goneWhileValidating) return goneWhileValidating;

    // Rate limiting counts only calls whose arguments passed validation. Calls that
    // then wait for (and possibly fail) human approval still consume quota, so an
    // agent cannot flood the user with approval prompts.
    const rateLimit = entry.info.maxCallsPerMinute;
    if (!this.rateLimiter.tryAcquire(name, rateLimit)) {
      return fail(
        "rate_limited",
        "RATE_LIMIT_EXCEEDED",
        `Rate limit exceeded for "${name}" (${rateLimit} calls/min)`,
        validatedArgs
      );
    }

    const needsConfirm =
      entry.info.confirm === "always" ||
      (entry.info.confirm === "destructive" && entry.info.destructive);

    let approvedBy: "auto" | "human" = "auto";
    if (needsConfirm) {
      try {
        let approvalCallbackApproved = false;
        let prompt: Promise<boolean> | undefined;
        const runApproval = async (): Promise<boolean> => {
          // One prompt per call, however often the client invokes the callback.
          prompt ??= this.requestHumanApproval(entry, validatedArgs, callSignal);
          const res = await prompt;
          approvalCallbackApproved = res === true;
          return res;
        };

        const approved =
          client && typeof client.requestUserInteraction === "function"
            ? await client.requestUserInteraction(runApproval)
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

    const goneWhileWaiting = unregistered();
    if (goneWhileWaiting) return goneWhileWaiting;

    this.emitToolStart(name);

    // An unusable per-call timeout must not switch the tool's own one off.
    const timeoutMs = clampTimeoutMs(callTimeoutMs) ?? entry.info.timeoutMs;
    try {
      const rawResult = await executeWithControls(
        (handlerSignal) =>
          entry.definition.handler(validatedArgs, {
            toolName: name,
            auditId,
            signal: handlerSignal
          }),
        timeoutMs,
        callSignal
      );

      // The tool has run: an unreadable result is still a success, or the agent would run it again.
      const finalData = sanitizeOpts ? trySanitize(rawResult, sanitizeOpts) : rawResult;

      const durationMs = Date.now() - startedAt;
      this.recordAudit({
        id: auditId,
        toolName: name,
        status: "success",
        args: this.sanitizeForLog(validatedArgs, entry),
        result: this.sanitizeForLog(finalData, entry),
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
      this.emitToolResult(entry, result as AgentCallResult<unknown>);
      return result;
    } catch (err) {
      if (err instanceof BridgeControlError) {
        return fail(err.auditStatus, err.code, err.message, validatedArgs, approvedBy);
      }
      const message = err instanceof Error ? err.message : String(err);
      return fail("error", "EXECUTION_ERROR", message, validatedArgs, approvedBy);
    }
  }

  /** For the audit log and approval prompts; includes the tool's own redaction options. */
  private logSanitizeOptions(entry?: InternalToolEntry): SanitizeOptions | null {
    const toolOpt = entry?.definition.sanitizeOutput;
    const opts = resolveSanitizeOptions(
      typeof toolOpt === "object" ? toolOpt : undefined,
      this.options.sanitize
    );
    if (!opts || !entry?.hiddenArgs.length) return opts;
    return { ...opts, redactKeys: [...(opts.redactKeys ?? []), ...entry.hiddenArgs] };
  }

  private sanitizeForLog(value: unknown, entry?: InternalToolEntry): unknown {
    const opts = this.logSanitizeOptions(entry);
    return opts ? trySanitize(value, opts) : value;
  }

  private sanitizeErrorMessage(message: string, opts: SanitizeOptions | null): string {
    if (!opts) return message;
    const sanitized = sanitizeAgentOutput(message, opts);
    return typeof sanitized === "string" ? sanitized : String(sanitized);
  }

  private argsForPrompt(
    entry: InternalToolEntry,
    args: unknown
  ): { shownArgs: unknown; omittedArgs?: string[] } {
    const opts = this.logSanitizeOptions(entry);
    if (!opts) return { shownArgs: args };
    try {
      const shown = sanitizeArgsForPrompt(args, entry.info.inputSchema, opts);
      return { shownArgs: shown.args, omittedArgs: shown.omitted };
    } catch {
      return { shownArgs: UNREADABLE };
    }
  }

  private requestHumanApproval(
    entry: InternalToolEntry,
    args: unknown,
    signal?: AbortSignal
  ): Promise<boolean> {
    const { shownArgs, omittedArgs } = this.argsForPrompt(entry, args);
    return this.approvals.request({
      owner: entry,
      info: entry.info,
      shownArgs,
      argsAltered: !isSameJson(args, shownArgs),
      omittedArgs,
      timeoutMs: this.options.approvalTimeoutMs,
      signal
    });
  }

  private recordAudit(entry: AgentAuditEntry): void {
    this.auditLog.record(entry);
    this.notify();
  }

  /**
   * Approves a pending human-in-the-loop confirmation request by ID.
   */
  approve(id: string): boolean {
    return this.approvals.approve(id);
  }

  /**
   * Rejects a pending human-in-the-loop confirmation request by ID.
   */
  reject(id: string, reason = "Rejected by user"): boolean {
    return this.approvals.reject(id, reason);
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
    const all = this.snapshot.auditLog;
    return filter ? filterAuditEntries(all, filter) : all;
  }

  /**
   * Clears all recorded audit log entries.
   */
  clearAuditLog(): void {
    if (this.auditLog.clear()) this.notify();
  }

  /**
   * Sets or updates a read-only application context key and ensures the
   * `get_page_context` tool is registered so agents can inspect live state.
   */
  setContext(key: string, value: unknown, description?: string): void {
    this.contexts.set(key, value, description);
    this.syncContextTool();
    this.notify();
  }

  /**
   * Removes a read-only context key and unregisters `get_page_context` if empty.
   */
  removeContext(key: string): void {
    if (!this.contexts.delete(key)) return;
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
      return snapshotArgs(this.getContext()) as Record<string, AgentContextEntry>;
    }
    return this.contexts.toSanitizedRecord(
      (key, value) => sanitizeNamed(key, value, sanitizeOpts),
      (text) => this.sanitizeErrorMessage(text, sanitizeOpts)
    );
  }

  /**
   * Lists active page context entries as standard MCP resource descriptors
   * using `dom2mcp://context/<encoded-key>` URIs (`application/json`).
   */
  listResources(): McpResourceDescriptor[] {
    const sanitizeOpts = resolveSanitizeOptions(undefined, this.options.sanitize);
    return this.contexts.listResources((text) => this.sanitizeErrorMessage(text, sanitizeOpts));
  }

  /**
   * Reads a single sanitized page context entry by MCP resource URI
   * (`dom2mcp://context/<encoded-key>`). Returns `null` for unknown or invalid URIs.
   */
  readResource(uri: string): McpResourceContent | null {
    return this.contexts.readResource(uri, (key, value) => {
      const opts = resolveSanitizeOptions(undefined, this.options.sanitize);
      return opts ? sanitizeNamed(key, value, opts) : value;
    });
  }

  private syncContextTool(): void {
    const toolName = this.options.contextToolName;
    // Derive registration state from the live registry rather than a sticky flag so
    // the context tool is restored after a manual `unregisterTool()` or an override.
    const registered =
      this.unregisterContextTool !== null &&
      this.tools.get(toolName)?.unregister === this.unregisterContextTool;
    if (this.contexts.size > 0 && !registered) {
      this.unregisterContextTool?.();
      this.unregisterContextTool = this.registerTool({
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
        handler: (args: { key?: string }) =>
          this.contexts.readValues(typeof args?.key === "string" ? args.key : undefined)
      });
    } else if (this.contexts.size === 0) {
      this.unregisterContextTool?.();
      this.unregisterContextTool = null;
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
    this.rateLimiter.clear();
    this.pendingReadyPromises.clear();
    this.toolResultListeners.clear();
    this.toolStartListeners.clear();
    this.shadowed.clear();
    this.unregisterContextTool = null;
    this.notify();
  }
}
