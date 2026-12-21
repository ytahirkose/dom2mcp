export {
  AgentBridge,
  createAgentBridge,
  createVercelAITools,
  detectWebMcpSupport,
  getDefaultBridge,
  type Dom2McpWindowGlobal
} from "./core/bridge";
export {
  scanDeclarativeTools,
  type DeclarativeFormToolResult,
  type ScanDeclarativeToolsOptions
} from "./core/declarative";
export {
  createProviderToolNameMap,
  exportToolsForProvider,
  type AnthropicExportedTool,
  type CreateVercelAIToolsOptions,
  type McpExportedTool,
  type OpenAiExportedTool,
  type ToolExportFormat,
  type VercelAiExecutableTool,
  type VercelAiExportedTool
} from "./core/export";
export { sanitizeAgentOutput } from "./core/sanitize";
export { toJsonSchema, validateArgs, type ValidationResult } from "./core/schema";
export type {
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
  AgentToolHandlerContext,
  AgentToolSchema,
  AuditLogFilter,
  ConfirmPolicy,
  FormToolAttributes,
  JsonSchemaObject,
  McpResourceContent,
  McpResourceDescriptor,
  NativeModelContext,
  NativeErrorDetails,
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
  ZodLikeSafeParseResult,
  ZodLikeSchema
} from "./types";
