import type { PlaywrightPageLike } from "../../playwright";
import { warn } from "../text";
import type { Dom2McpPageSession } from "../types";
import { openServerSession } from "./requests";
import type { Dom2McpServerOptions } from "./types";

/** Opens the page on first use, shares it, and opens a new one when the browser is gone. */
export class PageSessionHolder {
  private current: Promise<Dom2McpPageSession> | null = null;
  private opened: Dom2McpPageSession | null = null;
  private closed = false;

  constructor(private readonly options: Dom2McpServerOptions) {}

  readonly getPage = async (): Promise<PlaywrightPageLike> => {
    if (this.options.page) return this.options.page;
    if (this.closed) throw new Error("The server is closed.");
    const opening = this.current ?? this.open();
    const session = await opening;
    if (!session.isClosed?.()) return session.page;
    // Only the first of several waiting requests replaces the session.
    if (this.current === opening) {
      warn("The browser page is gone; opening a new one. State of the old page is lost.");
      this.current = null;
      void session.close().catch(() => undefined);
    }
    return this.getPage();
  };

  /** The page if there is one; never opens a browser. */
  get openPage(): PlaywrightPageLike | null {
    if (this.options.page) return this.options.page;
    return this.opened && !this.opened.isClosed?.() ? this.opened.page : null;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.opened?.close().catch(() => undefined);
  }

  private open(): Promise<Dom2McpPageSession> {
    const opening = openServerSession(this.options).then(async (session) => {
      if (this.closed) {
        await session.close().catch(() => undefined);
        throw new Error("The server is closed.");
      }
      this.opened = session;
      return session;
    });
    this.current = opening;
    opening.catch(() => {
      if (this.current === opening) this.current = null; // the next request tries again
    });
    return opening;
  }
}
