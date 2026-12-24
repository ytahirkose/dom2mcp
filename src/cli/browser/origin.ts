/**
 * `location.protocol + "//" + location.host`: equals `location.origin` for http(s), and unlike it
 * is usable for file: pages (`file://` instead of `null`).
 */
export function originKey(url: string): string {
  const { protocol, host } = new URL(url);
  return `${protocol}//${protocol === "file:" ? "" : host}`;
}

export function allowedOriginKeys(targetUrl: string, extra: readonly string[] = []): string[] {
  return [...new Set([targetUrl, ...extra].map(originKey))];
}
