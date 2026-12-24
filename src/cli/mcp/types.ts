import type { PlaywrightPageLike } from "../../playwright";
import type { ConnectPageOptions, Dom2McpPageSession } from "../types";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface Dom2McpServerOptions extends ConnectPageOptions {
  url?: string;
  page?: PlaywrightPageLike;
  connectPage?: (url: string, options?: ConnectPageOptions) => Promise<Dom2McpPageSession>;
}

export interface Dom2McpServer {
  handleMessage: (request: JsonRpcRequest) => Promise<JsonRpcResponse | null>;
  startStdio: (inputStream?: NodeJS.ReadableStream, outputStream?: NodeJS.WritableStream) => void;
  close: () => Promise<void>;
}
