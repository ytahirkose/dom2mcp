import type { PlaywrightPageLike } from "../../playwright";
import { listPageResources, readPageResource } from "../../playwright";
import { cleanText } from "../text";
import { INVALID_PARAMS, isRecord, RpcError } from "./jsonrpc";

const URI_PREFIX = "dom2mcp://context/";
const MIME_TYPE = "application/json";
/** Error code up to 2025-11-25; later revisions use "invalid params". */
const LEGACY_RESOURCE_NOT_FOUND = -32002;

const MAX_RESOURCES = 512;
const MAX_URI_LENGTH = 2_048;
const MAX_NAME_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 4_096;

/** Rebuilds the page's (untrusted) resource list from the fields this server offers. */
export async function listResources(page: PlaywrightPageLike): Promise<Record<string, unknown>> {
  const listed: unknown = await listPageResources(page);
  const byUri = new Map<string, object>();
  for (const entry of Array.isArray(listed) ? listed : []) {
    if (byUri.size === MAX_RESOURCES) break;
    if (!isRecord(entry) || typeof entry.uri !== "string" || typeof entry.name !== "string")
      continue;
    const { uri } = entry;
    if (
      !uri.startsWith(URI_PREFIX) ||
      uri.length > MAX_URI_LENGTH ||
      cleanText(uri, MAX_URI_LENGTH, false) !== uri
    )
      continue;
    const description = cleanText(entry.description, MAX_DESCRIPTION_LENGTH, true);
    byUri.set(uri, {
      uri,
      name: cleanText(entry.name, MAX_NAME_LENGTH, false),
      ...(description ? { description } : {}),
      mimeType: MIME_TYPE
    });
  }
  return { resources: [...byUri.values()] };
}

export async function readResource(
  getPage: () => Promise<PlaywrightPageLike>,
  uri: unknown,
  modern: boolean
): Promise<Record<string, unknown>> {
  if (typeof uri !== "string" || !uri) {
    throw new RpcError(INVALID_PARAMS, "Missing required parameter: uri");
  }
  const content: unknown = uri.startsWith(URI_PREFIX)
    ? await readPageResource(await getPage(), uri)
    : null;
  if (content === null || content === undefined) {
    const code = modern ? INVALID_PARAMS : LEGACY_RESOURCE_NOT_FOUND;
    const safeUri = cleanText(uri, 128, false);
    throw new RpcError(code, `Resource not found: ${safeUri}`, { uri: safeUri });
  }
  if (!isRecord(content) || typeof content.text !== "string") {
    throw new Error("the page returned an invalid resource");
  }
  return { contents: [{ uri, mimeType: MIME_TYPE, text: content.text }] };
}
