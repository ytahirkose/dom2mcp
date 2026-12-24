import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { resolveCallTimeoutMs } from "../config";

/**
 * Longest single message accepted from the browser. Page results are limited to 4 Mi characters
 * before they are sent; a page that defeats that check ends the connection, not this process.
 */
const MAX_CDP_MESSAGE_LENGTH = 64 * 1024 * 1024;

interface CdpMessage {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Chrome DevTools Protocol over `--remote-debugging-pipe` (NUL-separated JSON). Unlike a debugging
 * port, other local processes cannot connect to it, and the browser exits when this process dies.
 */
export class CdpClient {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<
    string,
    Set<(params: unknown, sessionId?: string) => void>
  >();
  private readonly closeListeners = new Set<() => void>();

  constructor(
    private readonly input: Writable,
    output: Readable
  ) {
    const decoder = new StringDecoder("utf8");
    let parts: string[] = [];
    let length = 0;
    output.on("data", (chunk: Buffer) => {
      let rest = decoder.write(chunk);
      let end = rest.indexOf("\0");
      while (end !== -1) {
        parts.push(rest.slice(0, end));
        const message = parts.join("");
        parts = [];
        length = 0;
        rest = rest.slice(end + 1);
        this.handleMessage(message);
        end = rest.indexOf("\0");
      }
      parts.push(rest);
      length += rest.length;
      if (length > MAX_CDP_MESSAGE_LENGTH) {
        parts = [];
        output.destroy();
        this.close();
      }
    });
    const onEnd = () => this.close();
    output.on("close", onEnd);
    output.on("end", onEnd);
    output.on("error", onEnd);
    input.on("error", onEnd);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: { sessionId?: string; timeoutMs?: number } = {}
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("The browser connection is closed."));
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? resolveCallTimeoutMs();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.input.write(`${JSON.stringify({ id, method, params, sessionId: options.sessionId })}\0`);
    });
  }

  on(method: string, listener: (params: unknown, sessionId?: string) => void): void {
    const set = this.listeners.get(method) ?? new Set();
    this.listeners.set(method, set);
    set.add(listener);
  }

  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.add(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("The browser connection is closed."));
    }
    this.pending.clear();
    this.input.end();
    for (const listener of this.closeListeners) listener();
  }

  private handleMessage(text: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(text) as CdpMessage;
    } catch {
      this.close(); // the framing is lost
      return;
    }
    if (message.id === undefined) {
      if (!message.method) return;
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params, message.sessionId);
      }
      return;
    }
    const command = this.pending.get(message.id);
    if (!command) return;
    this.pending.delete(message.id);
    clearTimeout(command.timer);
    if (message.error) command.reject(new Error(message.error.message || "CDP command error"));
    else command.resolve(message.result);
  }
}
