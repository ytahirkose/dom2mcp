import type { AgentAuditEntry, AuditLogFilter } from "../../types";

/** Bounded list of finished tool calls, newest last. */
export class AuditLog {
  private entries: AgentAuditEntry[] = [];

  constructor(private readonly maxEntries: number) {}

  list(): AgentAuditEntry[] {
    return [...this.entries];
  }

  record(entry: AgentAuditEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }

  /** Returns whether anything was removed. */
  clear(): boolean {
    if (this.entries.length === 0) return false;
    this.entries = [];
    return true;
  }
}

export function filterAuditEntries(
  all: AgentAuditEntry[],
  { toolName, status, source, since, limit }: AuditLogFilter
): AgentAuditEntry[] {
  const entries =
    toolName === undefined && status === undefined && source === undefined && since === undefined
      ? all
      : all.filter(
          (entry) =>
            (toolName === undefined || entry.toolName === toolName) &&
            (status === undefined || entry.status === status) &&
            (source === undefined || entry.source === source) &&
            (since === undefined || entry.timestamp >= since)
        );

  if (limit === undefined || limit === Number.POSITIVE_INFINITY) return entries;
  if (!(limit > 0)) return []; // zero, negative or NaN
  const count = Math.floor(limit);
  if (count === 0) return [];
  return count >= entries.length ? entries : entries.slice(-count);
}
