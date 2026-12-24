import type { RequestId } from "./jsonrpc";

/** How long the queue waits for a cancelled call to stop before it starts the next one. */
const CANCEL_GRACE_MS = 1_000;

interface QueuedCall {
  id: RequestId;
  /** Runs the call; `stop` resolves its page side early. */
  run: () => Promise<void>;
  stop: () => void;
  onCancelled: () => void;
}

/** Runs `tools/call` requests one at a time, so page and form state never race. */
export class CallQueue {
  private readonly waiting: QueuedCall[] = [];
  private running: (QueuedCall & { cancelled: () => void }) | null = null;

  constructor(private readonly onIdle: () => void) {}

  get isIdle(): boolean {
    return !this.running && this.waiting.length === 0;
  }

  add(call: QueuedCall): void {
    this.waiting.push(call);
    if (!this.running) void this.work();
  }

  cancel(id: RequestId): void {
    const index = this.waiting.findIndex((call) => call.id === id);
    if (index !== -1) {
      const [call] = this.waiting.splice(index, 1);
      call!.onCancelled(); // never runs
    } else if (this.running?.id === id) {
      this.running.cancelled();
    }
  }

  /** Drops every call that has not started. */
  clear(): void {
    for (const call of this.waiting.splice(0)) call.onCancelled();
  }

  private async work(): Promise<void> {
    for (let call = this.waiting.shift(); call; call = this.waiting.shift()) {
      const { run, stop, onCancelled } = call;
      const cancelled = new Promise<void>((resolve) => {
        let done = false;
        this.running = {
          ...call!,
          cancelled: () => {
            if (done) return;
            done = true;
            onCancelled();
            stop();
            setTimeout(resolve, CANCEL_GRACE_MS).unref();
          }
        };
      });
      await Promise.race([run(), cancelled]);
      this.running = null;
    }
    this.onIdle();
  }
}
