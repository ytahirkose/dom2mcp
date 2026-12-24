export const NAVIGATION_TIMEOUT_MS = 30_000;

export function navigationError(url: string, reason: string): Error {
  return new Error(`Could not open ${url}: ${reason}`);
}

/**
 * An error status alone is no failure: static hosts serve single-page apps through their 404 page.
 * Without a bridge it means that this is not the app.
 */
export function checkLoadedPage(url: string, status: number, bridgeFound: boolean): void {
  if (status >= 400 && !bridgeFound) throw navigationError(url, `HTTP ${status}`);
}
