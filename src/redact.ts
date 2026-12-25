/**
 * Privacy helpers: strip <private> blocks and redact common secret shapes
 * before anything reaches the local database.
 */

const SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  // Private key blocks
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: "[REDACTED_PRIVATE_KEY]" },
  // Bearer / authorization tokens
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replace: "$1[REDACTED]" },
  // Common API key prefixes
  { re: /\b(sk-[A-Za-z0-9_-]{12,})/g, replace: "[REDACTED_API_KEY]" },
  { re: /\b(sk-ant-[A-Za-z0-9_-]{12,})/g, replace: "[REDACTED_API_KEY]" },
  { re: /\b(ghp_[A-Za-z0-9]{20,})/g, replace: "[REDACTED_TOKEN]" },
  { re: /\b(gho_[A-Za-z0-9]{20,})/g, replace: "[REDACTED_TOKEN]" },
  { re: /\b(github_pat_[A-Za-z0-9_]{20,})/g, replace: "[REDACTED_TOKEN]" },
  { re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})/g, replace: "[REDACTED_TOKEN]" },
  { re: /\b(AKIA[0-9A-Z]{16})\b/g, replace: "[REDACTED_AWS_KEY]" },
  { re: /\b(AIza[0-9A-Za-z_-]{30,})/g, replace: "[REDACTED_GOOGLE_KEY]" },
  { re: /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, replace: "[REDACTED_JWT]" },
  // Credentials in URL / assignment
  { re: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, replace: "$1$2:[REDACTED]@" },
  {
    re: /\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*["']?)([^\s"',;]{4,})/gi,
    replace: "$1[REDACTED]",
  },
];

/** Remove <private>...</private> blocks (including nested tags and unclosed tails). */
export function stripPrivateTags(text: string): string {
  if (!text) return "";
  const tagRe = /<private\b[^>]*>|<\/private\s*>/gi;
  let out = "";
  let depth = 0;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(text)) !== null) {
    if (depth === 0) out += text.slice(last, match.index);
    if (/^<private\b/i.test(match[0])) {
      if (depth === 0) out += "[private]";
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
    }
    last = tagRe.lastIndex;
  }
  if (depth === 0) out += text.slice(last);
  return out;
}

/** Redact secret-looking strings. */
export function redactSecrets(text: string): string {
  if (!text) return "";
  let out = text;
  for (const { re, replace } of SECRET_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

/** Full sanitization pipeline. */
export function sanitizeText(text: unknown, enabled = true, maxLen = 4000): string {
  if (text === null || text === undefined) return "";
  let s = typeof text === "string" ? text : String(text);
  if (enabled) {
    s = stripPrivateTags(s);
    s = redactSecrets(s);
  }
  // Normalize control characters except newlines/tabs.
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  // Collapse excessive blank lines.
  s = s.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (maxLen > 0 && s.length > maxLen) {
    s = (maxLen > 1 ? s.slice(0, maxLen - 1).trimEnd() : "") + "…";
  }
  return s;
}

/** Sanitize a path or command fragment, keeping it single-line and bounded. */
export function sanitizeInline(value: unknown, enabled = true, maxLen = 200): string {
  return sanitizeText(value, enabled, maxLen).replace(/\s+/g, " ").trim();
}
