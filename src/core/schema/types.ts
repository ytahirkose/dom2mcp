/**
 * Result of validating tool input arguments against an `AgentToolSchema`.
 */
export type ValidationResult<T = unknown> =
  { success: true; data: T } | { success: false; error: string };
