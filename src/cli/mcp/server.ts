import { resolveMaxMessageSize } from "../config";
import { abortPageCall } from "../page-call";
import { CallQueue } from "./call-queue";
import type { RequestId } from "./jsonrpc";
import {
  errorResponse,
  INVALID_REQUEST,
  isRecord,
  isRequestId,
  PARSE_ERROR,
  RpcError,
  requestParams
} from "./jsonrpc";
import { LineReader } from "./line-reader";
import { PageSessionHolder } from "./page-session";
import { answerRequest } from "./requests";
import type { Dom2McpServer, Dom2McpServerOptions, JsonRpcRequest, JsonRpcResponse } from "./types";

/**
 * Time for running requests after the client closed stdin. Shorter than the 2 s after which MCP
 * SDK clients send SIGTERM.
 */
export const SHUTDOWN_GRACE_MS = 1_500;

const INVALID = errorResponse(null, new RpcError(INVALID_REQUEST, "Invalid Request"));

/**
 * Creates a stdio JSON-RPC 2.0 MCP server bound to a target URL (or injected `page`), lazily
 * opening and reusing a single browser page across requests.
 */
export function createDom2McpServer(options: Dom2McpServerOptions = {}): Dom2McpServer {
  const session = new PageSessionHolder(options);
  let lastCallId = 0;

  const answer = (request: JsonRpcRequest, callId = String(++lastCallId)) =>
    answerRequest(request, { getPage: session.getPage, headed: Boolean(options.headed), callId });

  const startStdio = (
    inputStream: NodeJS.ReadableStream = process.stdin,
    outputStream: NodeJS.WritableStream = process.stdout
  ) => {
    let ended = false;
    let closing = false;
    /** Requests other than tools/call that are still being answered. */
    const inFlight = new Set<{ id: unknown; cancelled: boolean }>();

    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      calls.clear();
      void session.close();
    };
    const closeWhenDone = (): void => {
      if (ended && inFlight.size === 0 && calls.isIdle) shutdown();
    };
    const calls = new CallQueue(closeWhenDone);

    const write = (message: JsonRpcResponse | JsonRpcResponse[]): void => {
      if (!closing) outputStream.write(`${JSON.stringify(message)}\n`);
    };

    /** Calls `reply` exactly once; with `null` when there is nothing to send. */
    const dispatch = (message: unknown, reply: (response: JsonRpcResponse | null) => void) => {
      if (!isRecord(message) || typeof message.method !== "string") {
        const id = isRecord(message) && isRequestId(message.id) ? message.id : null;
        return reply({ ...INVALID, id });
      }
      const { id } = message;
      // JSON-RPC / MCP ids are strings or numbers; never echo other values back
      // (and never queue them as tool calls). `null` stays a notification.
      if (id !== undefined && id !== null && !isRequestId(id)) return reply(INVALID);
      const request = message as unknown as JsonRpcRequest;

      if (request.method === "notifications/cancelled") {
        const requestId = requestParams(request).requestId as RequestId;
        calls.cancel(requestId);
        for (const entry of inFlight) if (entry.id === requestId) entry.cancelled = true;
        return reply(null);
      }
      if (request.method === "tools/call" && isRequestId(id)) {
        let replied = false;
        const replyOnce = (response: JsonRpcResponse | null) => {
          if (!replied) reply(response);
          replied = true;
        };
        const callId = String(++lastCallId);
        return calls.add({
          id,
          run: async () => replyOnce(await answer(request, callId)),
          stop: () => {
            const page = session.openPage;
            if (page) abortPageCall(page, callId).catch(() => undefined);
          },
          // MCP: a cancelled request gets no response.
          onCancelled: () => replyOnce(null)
        });
      }
      // Everything else is answered at once, even while a tools/call waits for approval.
      const entry = { id, cancelled: false };
      inFlight.add(entry);
      void answer(request).then((response) => {
        reply(entry.cancelled ? null : response);
        inFlight.delete(entry);
        closeWhenDone();
      });
    };

    /** JSON-RPC batches exist in 2025-03-26 only, where servers have to accept them. */
    const dispatchBatch = (batch: unknown[]): void => {
      if (batch.length === 0) write(INVALID);
      const responses: JsonRpcResponse[] = [];
      let open = batch.length;
      for (const message of batch) {
        dispatch(message, (response) => {
          if (response) responses.push(response);
          open -= 1;
          if (open === 0 && responses.length > 0) write(responses);
        });
      }
    };

    const maxMessageSize = resolveMaxMessageSize();
    const reader = new LineReader(
      maxMessageSize,
      (line) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return write(errorResponse(null, new RpcError(PARSE_ERROR, "Parse error")));
        }
        if (Array.isArray(message)) return dispatchBatch(message);
        dispatch(message, (response) => {
          if (response) write(response);
        });
      },
      () =>
        write(
          errorResponse(
            null,
            new RpcError(
              INVALID_REQUEST,
              `Invalid Request: message exceeds ${maxMessageSize} bytes (DOM2MCP_MAX_MESSAGE_BYTES)`
            )
          )
        )
    );

    inputStream.setEncoding?.("utf8");
    inputStream.on("data", (chunk: string | Buffer) => reader.push(chunk.toString()));
    inputStream.on("end", () => {
      reader.end();
      ended = true;
      // The client is leaving: calls that have not started must not act on the page any more.
      calls.clear();
      setTimeout(shutdown, SHUTDOWN_GRACE_MS).unref();
      closeWhenDone();
    });
    // The client closed its end of the pipe (EPIPE).
    outputStream.on("error", shutdown);
  };

  return { handleMessage: (request) => answer(request), startStdio, close: () => session.close() };
}
