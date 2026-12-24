import { DOM2MCP_VERSION } from "../config";
import { INVALID_PARAMS, isRecord, RpcError } from "./jsonrpc";
import { LEGACY_MCP_VERSIONS, MODERN_MCP_VERSIONS } from "./protocol";

const META = "io.modelcontextprotocol/";
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Page state is live, so clients must ask again; it belongs to one user, so nobody shares it. */
const NO_CACHE = { ttlMs: 0, cacheScope: "private" };
const CACHEABLE_METHODS = new Set([
  "server/discover",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "resources/read"
]);

export const SERVER_INFO: { name: string; version: string } = {
  name: "dom2mcp",
  version: DOM2MCP_VERSION
};

/**
 * True for a request of the stateless protocol (2026-07-28), false for one that belongs to the
 * `initialize` era. Decided per request, since a process may serve both. Throws for a stateless
 * request that is incomplete or names an unsupported version.
 */
export function isModernRequest(method: string, params: Record<string, unknown>): boolean {
  const meta = isRecord(params._meta) ? params._meta : {};
  const version = meta[`${META}protocolVersion`];
  if (method === "initialize") return false;
  if (version === undefined && method !== "server/discover") return false;

  if (typeof version !== "string") {
    throw new RpcError(INVALID_PARAMS, `Missing or invalid _meta["${META}protocolVersion"]`);
  }
  if (!MODERN_MCP_VERSIONS.includes(version)) {
    throw new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: [...MODERN_MCP_VERSIONS, ...LEGACY_MCP_VERSIONS],
      requested: version
    });
  }
  if (!isRecord(meta[`${META}clientCapabilities`])) {
    throw new RpcError(INVALID_PARAMS, `Missing or invalid _meta["${META}clientCapabilities"]`);
  }
  return true;
}

/** Adds the result fields that the stateless protocol requires. */
export function toModernResult(method: string, result: object): object {
  return {
    resultType: "complete",
    ...result,
    ...(CACHEABLE_METHODS.has(method) ? NO_CACHE : {}),
    _meta: { [`${META}serverInfo`]: SERVER_INFO }
  };
}
