export const DEFAULT_SENSITIVE_PATTERNS: readonly string[] = [
  "password",
  "passwords",
  "token",
  "secret",
  "secrets",
  "authorization",
  "cookie",
  "cookies",
  "apikey",
  "creditcard",
  "ssn",
  "credential",
  "credentials",
  "passphrase",
  "passwd",
  "pwd",
  "apikeys",
  "accesstokens",
  "refreshtokens",
  "authtokens",
  // Written as one lower-case word
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "idtoken",
  "bearertoken",
  "csrftoken",
  "xsrftoken",
  "clientsecret",
  "secretkey",
  // Matched as whole words / word combinations (see isSensitiveKey), so e.g.
  // "auth" matches `auth`, `authHeader`, `x-auth` but not `author` / `authority`.
  "auth",
  "jwt",
  "bearer",
  "privatekey",
  "accesskey",
  "signingkey",
  "encryptionkey",
  "sessionid",
  "sessiontoken",
  "sessionkey",
  "sid",
  "csrf",
  "xsrf",
  "cvv",
  "cvc"
];

export const DEFAULT_MAX_OUTPUT_CHARS = 8000;

export const DEFAULT_MAX_DEPTH = 12;

export const DEFAULT_MAX_ARRAY_LENGTH = 100;

export const DEFAULT_MAX_TOTAL_CHARS = 32_000;

export const DEFAULT_REDACTED_PLACEHOLDER = "[REDACTED]";
