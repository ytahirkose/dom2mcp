export {
  AgentBridge,
  createAgentBridge,
  detectWebMcpSupport,
  getDefaultBridge,
  type Dom2McpWindowGlobal
} from "./core/bridge";
export { sanitizeAgentOutput } from "./core/sanitize";
export { toJsonSchema, validateArgs, type ValidationResult } from "./core/schema";
export type {
  AgentAuditEntry,
  AgentAuditStatus,
  AgentBridgeOptions,
  AgentBridgeSnapshot,
  AgentCallOptions,
  AgentCallResult,
  AgentCallSource,
  AgentContextEntry,
  AgentToolDefinition,
  AgentToolHandlerContext,
  AgentToolSchema,
  ConfirmPolicy,
  FormToolAttributes,
  JsonSchemaObject,
  NativeModelContext,
  NativeModelContextClient,
  NativeModelContextRegisterOptions,
  NativeModelContextTool,
  NativeModelContextToolAnnotations,
  PendingApproval,
  RegisteredToolInfo,
  SanitizeOptions,
  StandardJsonSchemaProps,
  StandardSchemaIssue,
  StandardSchemaLike,
  StandardSchemaResult,
  WebMcpSupportInfo,
  ZodLikeSchema
} from "./types";
