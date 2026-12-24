import type { AgentToolSchema, StandardSchemaLike, ZodLikeSafeParseResult } from "../../types";
import { isStandardSchema, isZodLikeSchema } from "./guards";
import { formatStandardIssues } from "./standard-schema";
import { toJsonSchemaInternal } from "./to-json-schema";
import type { ValidationResult } from "./types";
import { validateAgainstJsonSchema } from "./validate-json-schema";

/**
 * Validates input arguments against a Zod-like schema, Standard Schema v1,
 * or plain JSON Schema object without bundling any external validator.
 */
export async function validateArgs(
  schema: AgentToolSchema | undefined,
  input: unknown
): Promise<ValidationResult> {
  if (!schema) {
    return { success: true, data: input ?? {} };
  }

  if (
    isZodLikeSchema(schema) &&
    (typeof schema.safeParseAsync === "function" || typeof schema.safeParse === "function")
  ) {
    let parsed: ZodLikeSafeParseResult;
    try {
      // Prefer the async parser so async refinements / transforms work; the sync
      // parser throws "Encountered Promise during synchronous parse" for those.
      parsed =
        typeof schema.safeParseAsync === "function"
          ? await schema.safeParseAsync(input)
          : schema.safeParse!(input);
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Validation failed"
      };
    }
    if (parsed.success) {
      return { success: true, data: parsed.data };
    }
    const issues = parsed.error?.issues;
    if (Array.isArray(issues) && issues.length > 0) {
      const msg = issues
        .map((issue) => {
          const path =
            issue.path && issue.path.length > 0 ? `args.${issue.path.join(".")}` : "args";
          return `${path}: ${issue.message}`;
        })
        .join("; ");
      return { success: false, error: msg };
    }
    return {
      success: false,
      error: parsed.error?.message ?? "Validation failed"
    };
  }

  if (isStandardSchema(schema)) {
    let result: Awaited<ReturnType<StandardSchemaLike["~standard"]["validate"]>>;
    try {
      result = await schema["~standard"].validate(input);
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Validation failed"
      };
    }
    if (result.issues && result.issues.length > 0) {
      return {
        success: false,
        error: formatStandardIssues(result.issues)
      };
    }
    return {
      success: true,
      // Also when it is `undefined`: falling back to `input` would pass unvalidated arguments.
      data: (result as { value?: unknown }).value
    };
  }

  // Not `toJsonSchema()`: no need to copy the schema for every call.
  const jsonSchema = toJsonSchemaInternal(schema, new WeakSet());
  let error: string | null;
  try {
    error = validateAgainstJsonSchema(jsonSchema, input, "args");
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    error = "args: nested too deeply"; // stack overflow through a recursive `$ref`
  }
  if (error) {
    return { success: false, error };
  }

  return { success: true, data: input };
}
