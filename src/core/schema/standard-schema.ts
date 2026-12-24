import type { StandardSchemaIssue } from "../../types";

function formatStandardPath(
  path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
): string {
  if (!path || path.length === 0) return "args";
  const parts = path.map((segment) =>
    typeof segment === "object" && segment !== null && "key" in segment
      ? String(segment.key)
      : String(segment)
  );
  return `args.${parts.join(".")}`;
}

export function formatStandardIssues(issues: ReadonlyArray<StandardSchemaIssue>): string {
  return issues.map((issue) => `${formatStandardPath(issue.path)}: ${issue.message}`).join("; ");
}
