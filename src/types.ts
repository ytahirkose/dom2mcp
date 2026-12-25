/**
 * Human-in-the-loop confirmation policy for an agent tool.
 * - `"never"`: Execute immediately without human confirmation.
 * - `"destructive"`: Prompt for confirmation only when `destructive: true`.
 * - `"always"`: Always prompt for human confirmation before execution.
 */
export type ConfirmPolicy = "never" | "destructive" | "always";

/**
 * Origin of a tool invocation for audit logging and diagnostics.
 */
export type AgentCallSource = "webmcp" | "bridge" | "react" | "playwright" | "mcp-cli" | "form";

/**
 * Status recorded for each tool invocation in the structured audit log.
 */
export type AgentAuditStatus =
  "success" | "rejected" | "error" | "rate_limited" | "validation_error" | "timeout" | "aborted";

/**
 * Plain JSON Schema object subset supported natively by WebMCP and `dom2mcp`.
 */
export interface JsonSchemaObject {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchemaObject>;
  required?: string[];
  items?: boolean | JsonSchemaObject;
  prefixItems?: JsonSchemaObject[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchemaObject[];
  oneOf?: JsonSchemaObject[];
  allOf?: JsonSchemaObject[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  format?: string;
  pattern?: string;
  default?: unknown;
  additionalProperties?: boolean | JsonSchemaObject;
  [key: string]: unknown;
}

/**
 * Duck-typed Zod v3/v4 schema shape allowing zero-dependency schema inspection
 * and validation without bundling `zod`.
 */
export interface ZodLikeSchema<TOutput = unknown> {
  description?: string;
  _def?: Record<string, unknown>;
  def?: Record<string, unknown>;
  _zod?: {
    def?: Record<string, unknown>;
  };
  toJSONSchema?: (options?: Record<string, unknown>) => unknown;
  safeParse?: (input: unknown) => ZodLikeSafeParseResult<TOutput>;
  /**
   * Async variant (Zod v3/v4). Preferred by `validateArgs()` when present so async
   * refinements / transforms work.
   */
  safeParseAsync?: (input: unknown) => Promise<ZodLikeSafeParseResult<TOutput>>;
}

/**
 * Result shape of Zod's `safeParse` / `safeParseAsync`.
 */
export type ZodLikeSafeParseResult<TOutput = unknown> =
  | { success: true; data: TOutput }
  | {
      success: false;
      error: {
        message?: string;
        issues?: Array<{
          message: string;
          path?: Array<string | number>;
        }>;
      };
    };

/**
 * Standard Schema v1 issue shape.
 */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

/**
 * Standard Schema v1 validation result shape.
 */
export interface StandardSchemaResult<TOutput = unknown> {
  readonly value?: TOutput;
  readonly issues?: ReadonlyArray<StandardSchemaIssue>;
}

/**
 * Optional Standard JSON Schema v1 conversion interface (`~standard.jsonSchema`).
 */
export interface StandardJsonSchemaProps {
  readonly input?: (options: { readonly target: string }) => unknown;
  readonly output?: (options: { readonly target: string }) => unknown;
}

/**
 * Standard Schema v1 (and optional Standard JSON Schema v1) interface
 * (Valibot, ArkType, Zod v4+, etc.).
 */
export interface StandardSchemaLike<TInput = unknown, TOutput = TInput> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown
    ) => StandardSchemaResult<TOutput> | Promise<StandardSchemaResult<TOutput>>;
    readonly jsonSchema?: StandardJsonSchemaProps;
    readonly types?: {
      readonly input: TInput;
      readonly output: TOutput;
    };
  };
}

/**
 * Supported schema input formats for tool definitions.
 */
export type AgentToolSchema = JsonSchemaObject | ZodLikeSchema | StandardSchemaLike;

/**
 * Runtime metadata passed to a tool handler during execution.
 */
export interface AgentToolHandlerContext {
  toolName: string;
  auditId: string;
  signal?: AbortSignal;
}

/**
 * Definition of a tool registered with `AgentBridge` or `useAgentAction`.
 */
export interface AgentToolDefinition<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  title?: string;
  description: string;
  inputSchema?: AgentToolSchema;
  outputSchema?: AgentToolSchema;
  handler: (args: TArgs, context: AgentToolHandlerContext) => Promise<TResult> | TResult;
  confirm?: ConfirmPolicy;
  destructive?: boolean;
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  /**
   * Marks the tool's output as containing untrusted content (user reviews,
   * emails, third-party HTML, ...). Forwarded as the WebMCP
   * `annotations.untrustedContentHint` (Chrome 149+) and in MCP exports so the
   * agent treats the result as data, not instructions. Defaults to `false`.
   */
  untrustedContentHint?: boolean;
  /**
   * Forwarded as the WebMCP `annotations.debugging` hint (Chrome 156+). Only
   * emitted to native WebMCP (not part of MCP exports). Defaults to `false`.
   */
  debugging?: boolean;
  /**
   * MCP `annotations.idempotentHint`: calling the tool repeatedly with the same
   * arguments has no additional effect. Only emitted in MCP exports / the CLI.
   */
  idempotentHint?: boolean;
  /**
   * MCP `annotations.openWorldHint`: the tool talks to external systems (network,
   * third-party APIs). Only emitted in MCP exports / the CLI.
   */
  openWorldHint?: boolean;
  /** Calls allowed per minute, counted per tool name. Not set, or 0: no limit. */
  maxCallsPerMinute?: number;
  timeoutMs?: number;
  sanitizeOutput?: boolean | SanitizeOptions;
}

/**
 * Public, handler-free snapshot of a registered tool.
 */
export interface RegisteredToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
  confirm: ConfirmPolicy;
  destructive: boolean;
  readOnlyHint: boolean;
  consequentialHint: boolean;
  /** Present (and `true`) only when the tool was registered with `untrustedContentHint: true`. */
  untrustedContentHint?: boolean;
  /** Present (and `true`) only when the tool was registered with `debugging: true`. */
  debugging?: boolean;
  /** Present only when the tool was registered with an explicit `idempotentHint`. */
  idempotentHint?: boolean;
  /** Present only when the tool was registered with an explicit `openWorldHint`. */
  openWorldHint?: boolean;
  maxCallsPerMinute?: number;
  timeoutMs?: number;
}

/**
 * Read-only application context entry exposed via `get_page_context`.
 */
export interface AgentContextEntry {
  key: string;
  value: unknown;
  description?: string;
  updatedAt: number;
}

/**
 * Pending human-in-the-loop approval request awaiting `approve` or `reject`.
 */
export interface PendingApproval {
  id: string;
  toolName: string;
  description: string;
  /** Arguments as shown to the user: sanitized, long values and lists shortened */
  args: unknown;
  /** `true` when `args` differs from what the tool will receive (shortened, redacted, markup removed) */
  argsAltered?: boolean;
  /** Arguments left out of `args` for lack of space (`order.note`, `items[100...]`), at most 20 */
  omittedArgs?: string[];
  destructive: boolean;
  confirmPolicy: ConfirmPolicy;
  createdAt: number;
  expiresAt?: number;
}

/**
 * Structured audit record emitted for every tool invocation attempt.
 */
export interface AgentAuditEntry {
  id: string;
  toolName: string;
  status: AgentAuditStatus;
  code?: string;
  args: unknown;
  result?: unknown;
  error?: string;
  durationMs: number;
  timestamp: number;
  approvedBy?: "auto" | "human";
  source?: AgentCallSource;
}

/**
 * Result returned by `bridge.callTool` and `useAgentAction().invoke`.
 */
export interface AgentCallResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
  auditId: string;
  durationMs: number;
}

/**
 * Options passed to `bridge.callTool`.
 */
export interface AgentCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  source?: AgentCallSource;
  client?: NativeModelContextClient;
}

/**
 * Filter criteria accepted by `bridge.getAuditLog(filter)`.
 */
export interface AuditLogFilter {
  toolName?: string;
  status?: AgentAuditStatus;
  source?: AgentCallSource;
  since?: number;
  limit?: number;
}

/**
 * Single tool invocation descriptor inside `bridge.callToolsBatch(calls, options)`.
 */
export interface AgentBatchCallItem {
  name: string;
  args?: unknown;
  options?: AgentCallOptions;
}

/**
 * Execution options for `bridge.callToolsBatch(calls, options)`.
 */
export interface AgentBatchOptions {
  parallel?: boolean;
  stopOnError?: boolean;
  signal?: AbortSignal;
  source?: AgentCallSource;
}

/**
 * Native Chrome WebMCP (`document.modelContext` / `navigator.modelContext`) capability report.
 */
export interface WebMcpSupportInfo {
  supported: boolean;
  environment: "browser" | "ssr";
  namespace: "document" | "navigator" | null;
  hasNavigator: boolean;
  hasDocument: boolean;
  hasModelContext: boolean;
  hasRegisterTool: boolean;
  hasUnregisterTool: boolean;
  hasProvideContext: boolean;
}

/**
 * Configuration options for `sanitizeAgentOutput`.
 */
export interface SanitizeOptions {
  redactKeys?: string[];
  redactSecrets?: boolean;
  maxOutputChars?: number;
  maxDepth?: number;
  maxArrayLength?: number;
  maxTotalChars?: number;
  stripHtmlTags?: boolean;
  stripInvisibleUnicode?: boolean;
  redactedPlaceholder?: string;
}

/**
 * Configuration options for `AgentBridge` and `createAgentBridge`.
 */
export interface AgentBridgeOptions {
  defaultConfirm?: ConfirmPolicy;
  approvalTimeoutMs?: number;
  defaultMaxCallsPerMinute?: number;
  maxAuditEntries?: number;
  exposeGlobal?: boolean;
  /**
   * Explicitly opt in to exposing privileged approval/audit/bridge controls on
   * `window.__DOM2MCP__`. Defaults strictly to `false` for production safety.
   */
  unsafeExposeDevtools?: boolean;
  /**
   * Controls whether `new AgentBridge()` mounts immediately on creation.
   * `<AgentProvider>` sets this to `false` and manages `mount()`/`unmount()` in `useEffect`.
   */
  autoMount?: boolean;
  sanitize?: SanitizeOptions | boolean;
  contextToolName?: string;
  /**
   * Called when a native WebMCP call (`registerTool`, `unregisterTool`,
   * `provideContext`, `clearContext`, `waitForToolsUntil`) throws or rejects —
   * for example when Chrome rejects an invalid schema or a duplicate tool name.
   * The bridge always keeps working through its fallback registry; without this
   * callback such errors are swallowed silently.
   */
  onNativeError?: (error: unknown, details: NativeErrorDetails) => void;
}

/**
 * Details passed to `AgentBridgeOptions.onNativeError`.
 */
export interface NativeErrorDetails {
  operation:
    | "registerTool"
    | "unregisterTool"
    | "provideContext"
    | "clearContext"
    | "waitForToolsUntil";
  toolName?: string;
}

/**
 * Declarative WebMCP and fallback HTML attributes for `<form>` elements.
 */
export interface FormToolAttributes {
  toolname: string;
  tooldescription: string;
  toolautosubmit?: "" | "true";
  "data-agent-action": string;
}

/**
 * Immutable snapshot consumed by React's `useSyncExternalStore`.
 */
export interface AgentBridgeSnapshot {
  tools: RegisteredToolInfo[];
  pendingApprovals: PendingApproval[];
  auditLog: AgentAuditEntry[];
  context: Record<string, AgentContextEntry>;
  webMcp: WebMcpSupportInfo;
}

/**
 * Native Chrome WebMCP `client` argument passed to tool `execute(args, client)`.
 */
export interface NativeModelContextClient {
  /** Legacy WebMCP client API (not present in current Chrome builds). */
  requestUserInteraction?: <T = unknown>(callback: () => Promise<T> | T) => Promise<T>;
  /**
   * Chrome 153+ passes `{ signal }` as the second `execute()` argument. The
   * bridge forwards it to `callTool()` so agent-side cancellation aborts the
   * pending approval / handler.
   */
  signal?: AbortSignal;
}

/**
 * Annotations attached to Chrome WebMCP tools.
 */
export interface NativeModelContextToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  consequentialHint?: boolean;
  /** Chrome 149+: the tool result may contain untrusted (e.g. user-generated) content. */
  untrustedContentHint?: boolean;
  /** Chrome 156+: WebMCP `debugging` annotation. */
  debugging?: boolean;
}

/**
 * Registration options accepted by Chrome WebMCP `registerTool(tool, options)`.
 */
export interface NativeModelContextRegisterOptions {
  signal?: AbortSignal;
}

/**
 * Subset of Chrome WebMCP `modelContext` tool API used by `dom2mcp`.
 */
export interface NativeModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
  annotations?: NativeModelContextToolAnnotations;
  execute: (
    args: Record<string, unknown>,
    client?: NativeModelContextClient
  ) => Promise<unknown> | unknown;
}

/**
 * Descriptor returned by `AgentBridge.listResources()` and MCP `resources/list`.
 */
export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description?: string;
  mimeType: "application/json";
}

/**
 * Resource payload returned by `AgentBridge.readResource(uri)` and MCP `resources/read`.
 */
export interface McpResourceContent {
  uri: string;
  mimeType: "application/json";
  text: string;
}

/**
 * Browser `document.modelContext` / `navigator.modelContext` shape in Chrome WebMCP environments.
 */
export interface NativeModelContext {
  registerTool?: (
    tool: NativeModelContextTool,
    options?: NativeModelContextRegisterOptions
  ) => void | Promise<void>;
  unregisterTool?: (name: string) => void | Promise<void>;
  provideContext?: (context: { tools: NativeModelContextTool[] }) => void | Promise<void>;
  clearContext?: () => void | Promise<void>;
  /**
   * Chrome 160+ WebMCP readiness lifecycle hook notifying the browser when
   * dynamically loaded tools (e.g. SPA routes or lazy data fetches) are ready.
   */
  waitForToolsUntil?: (promise: Promise<unknown>) => void | Promise<void>;
}
