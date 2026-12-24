import type { AgentContextEntry, McpResourceContent, McpResourceDescriptor } from "../../types";
import { setOwnProperty } from "../shared/objects";
import { CONTEXT_RESOURCE_PREFIX } from "./constants";

type Sanitize = (key: string, value: unknown) => unknown;
type SanitizeText = (text: string) => string;

const resourceUri = (key: string): string => `${CONTEXT_RESOURCE_PREFIX}${encodeURIComponent(key)}`;

/** Read-only page state published to agents (`setContext`). */
export class ContextStore {
  private readonly entries = new Map<string, AgentContextEntry>();

  get size(): number {
    return this.entries.size;
  }

  set(key: string, value: unknown, description?: string): void {
    this.entries.set(key, { key, value, description, updatedAt: Date.now() });
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  toRecord(): Record<string, AgentContextEntry> {
    const out: Record<string, AgentContextEntry> = {};
    for (const [key, entry] of this.entries) setOwnProperty(out, key, entry);
    return out;
  }

  /** Same as `toRecord()` for callers that must only see sanitized values. */
  toSanitizedRecord(
    sanitize: Sanitize,
    sanitizeText: SanitizeText
  ): Record<string, AgentContextEntry> {
    const out: Record<string, AgentContextEntry> = {};
    for (const [key, entry] of this.entries) {
      setOwnProperty(out, key, {
        key: entry.key,
        value: sanitize(entry.key, entry.value),
        ...(entry.description !== undefined
          ? { description: sanitizeText(entry.description) }
          : {}),
        updatedAt: entry.updatedAt
      });
    }
    return out;
  }

  /** Values only: one key when given (empty object if unknown), otherwise all of them. */
  readValues(onlyKey?: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (onlyKey) {
      const entry = this.entries.get(onlyKey);
      if (entry) setOwnProperty(out, onlyKey, entry.value);
      return out;
    }
    for (const [key, entry] of this.entries) setOwnProperty(out, key, entry.value);
    return out;
  }

  listResources(sanitizeText: SanitizeText): McpResourceDescriptor[] {
    return Array.from(this.entries.values(), (entry) => ({
      uri: resourceUri(entry.key),
      name: entry.key,
      ...(entry.description !== undefined ? { description: sanitizeText(entry.description) } : {}),
      mimeType: "application/json" as const
    }));
  }

  readResource(uri: string, sanitize: Sanitize): McpResourceContent | null {
    if (typeof uri !== "string" || !uri.startsWith(CONTEXT_RESOURCE_PREFIX)) return null;
    let key: string;
    try {
      key = decodeURIComponent(uri.slice(CONTEXT_RESOURCE_PREFIX.length));
    } catch {
      return null;
    }
    const entry = key ? this.entries.get(key) : undefined;
    if (!entry) return null;

    const safeValue = sanitize(entry.key, entry.value);
    let text: string;
    try {
      text = JSON.stringify(safeValue === undefined ? null : safeValue, null, 2);
    } catch {
      text = JSON.stringify(String(safeValue));
    }
    return { uri: resourceUri(entry.key), mimeType: "application/json", text };
  }
}
