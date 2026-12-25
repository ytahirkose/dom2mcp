import { isSensitiveKey, sensitiveKeys } from "./sensitive-keys";

const NO_CUSTOM_KEYS = sensitiveKeys(undefined);

// Value-level secret detectors applied before truncation.
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

// JWTs: same matches as `\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b`
// (1.7.0), found by redactJwts() in linear time.
const JWT_START_RE = /\beyJ/g;

const BASE64URL_RUN_RE = /[A-Za-z0-9_-]*/y;

const JWT_TAIL_RE = /\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/y;

// `Authorization: Basic <base64>` (standard or URL-safe). Only with the header name,
// and only when the value decodes to `user:password` (see redactBasicAuth), so
// prose such as "Authorization: Basic auth is required" is kept.
const BASIC_AUTH_HEADER_RE =
  /\b(Authorization\s*:\s*Basic\s+)([A-Za-z0-9+/_-]{4,}={0,2})(?![A-Za-z0-9+/_=-])/gi;

const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{10,}\b/g;

const GITHUB_CLASSIC_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g;

// Installation tokens (also the GITHUB_TOKEN of Actions) hold a JWT since 2026: `ghs_<jwt>`.
// GitHub's own pattern, except that it does not take the full stop after a token.
const GITHUB_INSTALLATION_TOKEN_RE = /\bghs_[A-Za-z0-9._-]{35,}[A-Za-z0-9_-]/g;

const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g;

const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{12,}\b/g;

// Temporary AWS keys. A digit is required: `ASIAPACIFICREGION01` style names are rare, words are not.
const AWS_SESSION_KEY_RE = /\bASIA(?=[A-Z]{0,15}[0-9])[0-9A-Z]{16}\b/g;

const GITLAB_TOKEN_RE = /\bglpat-[A-Za-z0-9_-]{20,}/g;

const NPM_TOKEN_RE = /\bnpm_[A-Za-z0-9]{36}\b/g;

const HUGGING_FACE_TOKEN_RE = /\bhf_[A-Za-z0-9]{34}\b/g;

const SENDGRID_KEY_RE = /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g;

const DIGITALOCEAN_TOKEN_RE = /\bdo[opr]_v1_[a-f0-9]{64}\b/g;

const SUPABASE_KEY_RE = /\bsb_secret_[A-Za-z0-9_-]{20,}/g;

const WEBHOOK_SECRET_RE = /\bwhsec_[A-Za-z0-9+/]{24,}={0,2}/g;

const STRIPE_KEY_RE = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g;

const SLACK_TOKEN_RE = /\b(?:xox[baprs]|xapp-\d)-[A-Za-z0-9-]{10,}\b/g;

const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;

// The password may contain `@` (up to the last one before the host).
const URL_BASIC_AUTH_RE =
  /\b((?:https?|wss?|ftps?|smtps?|amqps?|postgres(?:ql)?|mysql|mariadb|mssql|sqlserver|mongodb(?:\+srv)?|rediss?):\/\/)([^:@/\s]*):([^@/\s]+(?:@[^@/\s,;"'<>()]+)*)@/gi;

// Connection strings often carry an unescaped `/` in the password. Not `host:5432/db@x`,
// and at most 256 characters, so that repeated `redis://a:` stays linear.
const DB_URL_AUTH_RE =
  /\b((?:amqps?|postgres(?:ql)?|mysql|mariadb|mssql|sqlserver|mongodb(?:\+srv)?|rediss?):\/\/)([^:@/\s]*):(?!\d{1,5}\/)([^@\s"'<>]{1,256})@/gi;

// `"password":"..."` inside a string, i.e. JSON that a tool returned as text.
const JSON_PAIR_RE = /"([^"\\]{1,64})"(\s{0,8}:\s{0,8})"((?:[^"\\]|\\.)+)"/g;

// `password=...` in connection strings, .env files and query strings.
const ASSIGNMENT_RE =
  /\b((?:password|passwd|pwd|secret|client_secret|api_?key|access_token|refresh_token)=)([^\s&"'<>;,(){}[\]$%]{6,})/gi;

/** One ordinary word: "bearer securities", "Bearer authentication." */
const PROSE_WORD_RE = /^[A-Za-z][a-z]{0,15}[.-]?$/;

/** Prefixes of real `sk-` keys; without one, only lower-case words are a slug (`sk-loading-spinner`). */
const SK_KEY_PREFIX_RE = /(?:^|-)sk-(?:proj|ant|or|svcacct|admin|live|test)-/;
const SLUG_RE = /^sk-[a-z]{1,12}(?:[-_][a-z]{1,12})*$/;

/** Whether `Bearer <token>` is prose. After `Authorization:` it never is. */
function isBearerProse(match: string, offset: number, text: string): boolean {
  return (
    PROSE_WORD_RE.test(match.slice(6).trimStart()) &&
    !/authorization["']?\s{0,8}[:=]\s{0,8}["']?$/i.test(
      text.slice(Math.max(0, offset - 40), offset)
    )
  );
}

export function redactStringSecrets(text: string, placeholder: string): string {
  // Replacement functions, not strings: a custom placeholder such as "<$&>" must
  // not be read as a replacement pattern (which would re-insert the secret).
  const literal = (): string => placeholder;
  return (
    redactJwts(text, placeholder)
      .replace(URL_BASIC_AUTH_RE, (_match, protocol: string) => `${protocol}${placeholder}@`)
      .replace(DB_URL_AUTH_RE, (_match, protocol: string) => `${protocol}${placeholder}@`)
      .replace(PEM_PRIVATE_KEY_RE, literal)
      .replace(BEARER_TOKEN_RE, (match: string, offset: number, whole: string) =>
        isBearerProse(match, offset, whole) ? match : placeholder
      )
      .replace(STRIPE_KEY_RE, literal)
      .replace(OPENAI_KEY_RE, (match: string) =>
        SLUG_RE.test(match) && !SK_KEY_PREFIX_RE.test(match) ? match : placeholder
      )
      .replace(SLACK_TOKEN_RE, literal)
      .replace(GOOGLE_API_KEY_RE, literal)
      .replace(GITHUB_PAT_RE, literal)
      .replace(GITHUB_INSTALLATION_TOKEN_RE, literal)
      .replace(GITHUB_CLASSIC_TOKEN_RE, literal)
      .replace(AWS_ACCESS_KEY_RE, literal)
      .replace(AWS_SESSION_KEY_RE, literal)
      .replace(GITLAB_TOKEN_RE, literal)
      .replace(NPM_TOKEN_RE, literal)
      .replace(HUGGING_FACE_TOKEN_RE, literal)
      .replace(SENDGRID_KEY_RE, literal)
      .replace(DIGITALOCEAN_TOKEN_RE, literal)
      .replace(SUPABASE_KEY_RE, literal)
      .replace(WEBHOOK_SECRET_RE, literal)
      // From here on by context, so the detectors above see every token whole.
      .replace(JSON_PAIR_RE, (match: string, key: string, colon: string, value: string) =>
        value !== placeholder && isSensitiveKey(key, value, NO_CUSTOM_KEYS)
          ? `"${key}"${colon}"${placeholder}"`
          : match
      )
      // A digit is required, so code and prose (`password=getPassword`) stay readable.
      .replace(ASSIGNMENT_RE, (match: string, name: string, value: string) =>
        /\d/.test(value) ? `${name}${placeholder}` : match
      )
      .replace(BASIC_AUTH_HEADER_RE, (match: string, prefix: string, value: string) =>
        decodesToCredentials(value) ? `${prefix}${placeholder}` : match
      )
  );
}

/** Whether a Basic auth value is base64 (or base64url) of `user:password`. */
function decodesToCredentials(value: string): boolean {
  const body = value.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (body.length % 4 === 1 || typeof atob !== "function") return false;
  try {
    return atob(body + "=".repeat((4 - (body.length % 4)) % 4)).includes(":");
  } catch {
    return false;
  }
}

/**
 * Replaces JWTs. Equivalent to the 1.7.0 regex: its first segment is greedy over
 * base64url characters and must be followed by `.`, so it always spans the whole
 * base64url run after `eyJ`; a start that fails therefore fails for every later
 * start in the same run, and the scan resumes after the run (linear time).
 */
function redactJwts(text: string, placeholder: string): string {
  let out = "";
  let from = 0;
  JWT_START_RE.lastIndex = 0;
  for (let m = JWT_START_RE.exec(text); m !== null; m = JWT_START_RE.exec(text)) {
    BASE64URL_RUN_RE.lastIndex = m.index + 3;
    BASE64URL_RUN_RE.exec(text);
    const runEnd = BASE64URL_RUN_RE.lastIndex;
    JWT_TAIL_RE.lastIndex = runEnd;
    if (runEnd - m.index >= 7 && JWT_TAIL_RE.exec(text)) {
      out += text.slice(from, m.index) + placeholder;
      from = JWT_TAIL_RE.lastIndex;
      JWT_START_RE.lastIndex = from;
    } else {
      JWT_START_RE.lastIndex = runEnd;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}
