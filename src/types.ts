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
export type AgentCallSource = "webmcp" | "bridge" | "react";

/**
 * Status recorded for each tool invocation in the structured audit log.
 */
export type AgentAuditStatus =
  | "success"
  | "rejected"
  | "error"
  | "rate_limited"
  | "validation_error"
  | "timeout"
  | "aborted";

/**
 * Plain JSON Schema object subset supported natively by WebMCP and `dom2mcp`.
 */
export interface JsonSchemaObject {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchemaObject>;
  required?: string[];
  items?: JsonSchemaObject;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchemaObject[];
  oneOf?: JsonSchemaObject[];
  allOf?: JsonSchemaObject[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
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
  safeParse?: (
    input: unknown
  ) =>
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
}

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
 * Standard Schema v1 interface (Valibot, ArkType, Zod v4+, etc.).
 */
export interface StandardSchemaLike<TInput = unknown, TOutput = TInput> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown
    ) => StandardSchemaResult<TOutput> | Promise<StandardSchemaResult<TOutput>>;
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
export interface AgentToolDefinition<
  TArgs = Record<string, unknown>,
  TResult = unknown
> {
  name: string;
  description: string;
  inputSchema?: AgentToolSchema;
  handler: (args: TArgs, context: AgentToolHandlerContext) => Promise<TResult> | TResult;
  confirm?: ConfirmPolicy;
  destructive?: boolean;
  readOnlyHint?: boolean;
  maxCallsPerMinute?: number;
  timeoutMs?: number;
  sanitizeOutput?: boolean | SanitizeOptions;
}

/**
 * Public, handler-free snapshot of a registered tool.
 */
export interface RegisteredToolInfo {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
  confirm: ConfirmPolicy;
  destructive: boolean;
  readOnlyHint: boolean;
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
  args: unknown;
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
}

/**
 * Native Chrome WebMCP (`navigator.modelContext`) capability report.
 */
export interface WebMcpSupportInfo {
  supported: boolean;
  environment: "browser" | "ssr";
  hasNavigator: boolean;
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
  maxOutputChars?: number;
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
  sanitize?: SanitizeOptions | boolean;
  contextToolName?: string;
}

/**
 * Declarative WebMCP and fallback HTML attributes for `<form>` elements.
 */
export interface FormToolAttributes {
  toolname: string;
  tooldescription: string;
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
 * Subset of Chrome WebMCP `navigator.modelContext` API used by `dom2mcp`.
 */
export interface NativeModelContextTool {
  name: string;
  description: string;
  inputSchema?: JsonSchemaObject;
  annotations?: {
    readOnlyHint?: boolean;
  };
  execute: (args: Record<string, unknown>, client?: unknown) => Promise<unknown> | unknown;
}

/**
 * Browser `navigator.modelContext` shape in Chrome WebMCP environments.
 */
export interface NativeModelContext {
  registerTool?: (tool: NativeModelContextTool) => void;
  unregisterTool?: (name: string) => void;
  provideContext?: (context: { tools: NativeModelContextTool[] }) => void;
  clearContext?: () => void;
}
