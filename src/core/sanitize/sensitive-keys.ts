import { DEFAULT_SENSITIVE_PATTERNS } from "./options";

/** Key names to redact: the built-in ones, and the caller's `redactKeys` (no exceptions). */
export interface SensitiveKeys {
  custom: KeyPatterns;
  builtIn: KeyPatterns;
}

interface KeyPatterns {
  names: Set<string>;
  longest: number;
}

/** Joined words shorter than this do not count: `s_id` is not `sid`. */
const MIN_JOINED_LENGTH = 4;

/** A key ending in one of these describes a secret instead of holding it (`token_count`). */
const METADATA_WORDS = new Set([
  "consent",
  "count",
  "counts",
  "enabled",
  "expiration",
  "expires",
  "expiry",
  "length",
  "limit",
  "limits",
  "policy",
  "provider",
  "providers",
  "required",
  "status",
  "type",
  "usage"
]);

/** Pagination cursors. Not `pageToken` alone: Facebook calls an access token that. */
const CURSOR_KEYS = new Set([
  "nextpagetoken",
  "prevpagetoken",
  "previouspagetoken",
  "continuationtoken",
  "nextcontinuationtoken"
]);

function normalizeKey(key: string): { compact: string; words: string[] } {
  const words = key
    .replace(/OAuth/g, "Oauth")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    // End of an acronym: `DBPassword` -> `DB_Password`
    .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1_")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return { compact: words.join(""), words };
}

function toPatterns(names: Set<string>): KeyPatterns {
  let longest = 0;
  for (const name of names) longest = Math.max(longest, name.length);
  return { names, longest };
}

const BUILT_IN = toPatterns(new Set(DEFAULT_SENSITIVE_PATTERNS));

export function sensitiveKeys(redactKeys: unknown): SensitiveKeys {
  const custom = new Set<string>();
  for (const key of Array.isArray(redactKeys) ? (redactKeys as string[]) : []) {
    const { compact } = normalizeKey(key);
    if (compact) custom.add(compact);
    custom.add(key.toLowerCase());
  }
  return { custom: toPatterns(custom), builtIn: BUILT_IN };
}

function matches(words: string[], { names, longest }: KeyPatterns): boolean {
  // Whole words, and word combinations (`user_api_key` -> `apikey`). A combination longer
  // than the longest name cannot match, which keeps this linear in the key length.
  for (let start = 0; start < words.length; start += 1) {
    let joined = words[start]!;
    if (names.has(joined)) return true;
    for (let end = start + 1; end < words.length && joined.length < longest; end += 1) {
      joined += words[end]!;
      if (joined.length >= MIN_JOINED_LENGTH && names.has(joined)) return true;
    }
  }
  return false;
}

/** Whether the value under `key` is redacted. */
export function isSensitiveKey(key: string, value: unknown, keys: SensitiveKeys): boolean {
  const { compact, words } = normalizeKey(key);
  const { custom, builtIn } = keys;
  if (custom.names.size > 0) {
    if (custom.names.has(key.toLowerCase()) || custom.names.has(compact)) return true;
    if (matches(words, custom)) return true;
  }
  // A flag (`hasPassword: true`) or an empty field gives nothing away.
  if (typeof value === "boolean" || value === null || value === undefined) return false;
  if (!matches(words, builtIn)) return false;
  const last = words[words.length - 1] === "at" ? words[words.length - 2] : words[words.length - 1];
  return !METADATA_WORDS.has(last!) && !CURSOR_KEYS.has(compact);
}
