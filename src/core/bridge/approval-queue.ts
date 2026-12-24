import type { PendingApproval, RegisteredToolInfo } from "../../types";
import { BridgeControlError } from "./errors";
import { nextId } from "./ids";
import { clampTimeoutMs } from "./signals";

interface PendingEntry {
  owner: object;
  approval: PendingApproval;
  resolve: (approved: boolean) => void;
  reject: (err: BridgeControlError) => void;
  cleanup: () => void;
}

export interface ApprovalRequest {
  /** Identifies the registration that asked, see `rejectOwnedBy`. */
  owner: object;
  info: RegisteredToolInfo;
  /** What the prompt shows: the sanitized arguments. */
  shownArgs: unknown;
  /** Whether `shownArgs` differs from what the handler receives. */
  argsAltered: boolean;
  omittedArgs?: string[];
  timeoutMs: number | undefined;
  signal?: AbortSignal;
}

/** Tool calls waiting for a person. Every entry leaves the queue exactly once. */
export class ApprovalQueue {
  private readonly entries = new Map<string, PendingEntry>();

  constructor(private readonly onChange: () => void) {}

  list(): PendingApproval[] {
    return Array.from(this.entries.values(), (entry) => entry.approval);
  }

  request({
    owner,
    info,
    shownArgs,
    argsAltered,
    omittedArgs,
    timeoutMs: rawTimeoutMs,
    signal
  }: ApprovalRequest): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.reject(
        new BridgeControlError("ABORTED", "aborted", "Approval aborted before prompt")
      );
    }

    const id = nextId("apr");
    const createdAt = Date.now();
    const timeoutMs = clampTimeoutMs(rawTimeoutMs);
    const approval: PendingApproval = {
      id,
      toolName: info.name,
      description: info.description,
      args: shownArgs,
      ...(argsAltered ? { argsAltered: true } : {}),
      ...(omittedArgs?.length ? { omittedArgs } : {}),
      destructive: info.destructive,
      confirmPolicy: info.confirm,
      createdAt,
      expiresAt: timeoutMs !== undefined ? createdAt + timeoutMs : undefined
    };

    return new Promise<boolean>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        this.settle(id, (entry) =>
          entry.reject(
            new BridgeControlError("ABORTED", "aborted", `Approval for "${info.name}" was aborted`)
          )
        );
      };

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.settle(id, (entry) =>
            entry.reject(
              new BridgeControlError(
                "APPROVAL_TIMEOUT",
                "timeout",
                `Approval timed out after ${timeoutMs}ms for "${info.name}"`
              )
            )
          );
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      this.entries.set(id, {
        owner,
        approval,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        }
      });
      this.onChange();
    });
  }

  approve(id: string): boolean {
    return this.settle(id, (entry) => entry.resolve(true));
  }

  reject(id: string, reason: string): boolean {
    return this.settle(id, (entry) =>
      entry.reject(new BridgeControlError("APPROVAL_REJECTED", "rejected", reason))
    );
  }

  /** Rejects what one registration is waiting for (its tool is gone). */
  rejectOwnedBy(owner: object, error: () => BridgeControlError): void {
    for (const [id, entry] of Array.from(this.entries)) {
      if (entry.owner === owner) this.settle(id, (pending) => pending.reject(error()));
    }
  }

  /** Rejects everything that is waiting. The caller notifies once afterwards. */
  rejectAll(error: () => BridgeControlError): void {
    for (const [id, entry] of this.entries) {
      this.entries.delete(id);
      entry.cleanup();
      entry.reject(error());
    }
  }

  private settle(id: string, finish: (entry: PendingEntry) => void): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    entry.cleanup();
    // Listeners see the shorter queue before the caller continues.
    this.onChange();
    finish(entry);
    return true;
  }
}
