import { errorMessage } from "../text";
import type { JsonRpcRequest, JsonRpcResponse } from "./types";

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export type RequestId = string | number;

/** Thrown by request handlers to answer with a JSON-RPC error instead of a result. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export function errorResponse(id: RequestId | null, error: unknown): JsonRpcResponse {
  const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
  const data = error instanceof RpcError ? error.data : undefined;
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message: errorMessage(error), ...(data === undefined ? {} : { data }) }
  };
}

export function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requestParams(request: JsonRpcRequest): Record<string, unknown> {
  return isRecord(request.params) ? request.params : {};
}
