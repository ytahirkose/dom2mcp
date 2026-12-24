export type PageErrorCode =
  "ORIGIN_NOT_ALLOWED" | "PAGE_NAVIGATED" | "PAGE_TIMEOUT" | "RESULT_TOO_LARGE" | "BROWSER_CLOSED";

/** A failure of the page or browser, as opposed to an error a page tool reports. */
export class PageError extends Error {
  constructor(
    readonly code: PageErrorCode,
    message: string,
    /** The page code was started, so its side effects may have happened. */
    readonly mayHaveRun: boolean
  ) {
    super(message);
    this.name = "PageError";
  }
}
