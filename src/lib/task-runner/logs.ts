import { TASK_LOG_MAX_BYTES } from "./types";

const ANSI_ESCAPE_PATTERN = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const SECRET_ASSIGNMENT_PATTERN = /(["']?\b(?=\w*(?:TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_?KEY|DATABASE_URL|CREDENTIAL|DSN))\w+["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s"',}]+)/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const COMMON_TOKEN_PATTERN = /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g;
const URL_CREDENTIAL_PATTERN = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@"']+@/gi;

export type SanitizeTaskLogOptions = {
  maxBytes?: number;
  workspacePaths?: string[];
  secrets?: string[];
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoded = Buffer.from(value, "utf8");

  if (encoded.byteLength <= maxBytes) {
    return value;
  }

  const limit = maxBytes === TASK_LOG_MAX_BYTES ? "1 MiB" : maxBytes + " bytes";
  const marker = "\n[log truncated at " + limit + "]\n";
  const suffix = marker.length <= maxBytes ? marker : "";
  let end = Math.max(0, Math.floor(maxBytes) - suffix.length);
  // Drop an incomplete code point when the first excluded byte is a continuation.
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString("utf8") + suffix;
}

export function sanitizeTaskLog(input: string, options: SanitizeTaskLogOptions = {}): string {
  const maxBytes = options.maxBytes ?? TASK_LOG_MAX_BYTES;
  let output = input
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replaceAll("\0", "") // PostgreSQL text fields cannot store NUL.
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(COMMON_TOKEN_PATTERN, "[REDACTED]")
    .replace(URL_CREDENTIAL_PATTERN, "$1[REDACTED]@")
    .replace(SECRET_ASSIGNMENT_PATTERN, "$1[REDACTED]");

  for (const workspacePath of options.workspacePaths ?? []) {
    if (workspacePath) {
      output = output.replace(new RegExp(escapeRegExp(workspacePath), "g"), "[workspace]");
    }
  }

  for (const secret of options.secrets ?? []) {
    if (secret.length >= 4) {
      output = output.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
    }
  }

  return truncateUtf8(output, maxBytes);
}
