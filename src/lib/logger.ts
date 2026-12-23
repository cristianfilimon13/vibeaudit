import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

import { sanitizeText } from "@/lib/log-scrub";
import { getRequestContext } from "@/lib/request-context";

export { sanitizeText, scrubSecretsFromText } from "@/lib/log-scrub";

/**
 * Per-process service tag (`web` vs `worker`) attached to every log line via
 * `defaultMeta`. The worker boot sets `LOG_SERVICE=worker`; everything
 * else defaults to `web`. `"service"` is already in `RESERVED_INFO_KEYS` so the
 * PII sanitizer leaves it untouched.
 */
const LOG_SERVICE = process.env.LOG_SERVICE ?? "web";

function sanitize(obj: unknown): unknown {
  if (typeof obj === "string") {
    // Value-level scrubbing catches secret-SHAPED values that slipped in under
    // an innocuous key name (e.g. `{ data: "sk-ant-..." }`). Key-name redaction
    // below only catches keys literally named password/secret/token/api_key, so
    // the shared allow-list + Bearer is the backstop.
    return sanitizeText(obj);
  }
  if (obj && typeof obj === "object") {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey.includes("password") ||
        lowerKey.includes("secret") ||
        lowerKey.includes("token") ||
        lowerKey.includes("api_key") ||
        lowerKey.includes("apikey")
      ) {
        sanitized[key] = "[REDACTED]";
      } else {
        sanitized[key] = sanitize(value);
      }
    }
    return sanitized;
  }
  return obj;
}

// Winston spreads meta passed as the second arg into top-level info keys
// (so `log.info("msg", { email })` lands as `info.email`, not `info.meta.email`).
// Sanitize both shapes so PII regexes always run on user-supplied fields.
const RESERVED_INFO_KEYS = new Set([
  "level",
  "message",
  "timestamp",
  "service",
]);
const sanitizeFormat = winston.format((info) => {
  if (info.meta) {
    info.meta = sanitize(info.meta);
  }
  const obj = info as unknown as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (RESERVED_INFO_KEYS.has(key) || key === "meta") continue;
    obj[key] = sanitize(obj[key]);
  }
  return info;
});

// Pull correlation ids from the ambient AsyncLocalStorage context (a web request
// or a worker job) so every log line carries `requestId`/`auditRunId` without the
// call site passing them. An explicit value in the call's meta wins; outside any
// context the store is undefined and this is a no-op.
const contextFormat = winston.format((info) => {
  const ctx = getRequestContext();
  if (ctx) {
    if (ctx.requestId && info.requestId === undefined) info.requestId = ctx.requestId;
    if (ctx.auditRunId && info.auditRunId === undefined) info.auditRunId = ctx.auditRunId;
  }
  return info;
});

const consoleFormat =
  process.env.NODE_ENV === "production"
    ? winston.format.combine(
        winston.format.timestamp(),
        contextFormat(),
        sanitizeFormat(),
        winston.format.json()
      )
    : winston.format.combine(
        winston.format.timestamp({ format: "HH:mm:ss" }),
        contextFormat(),
        sanitizeFormat(),
        winston.format.colorize(),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
          const metaStr = Object.keys(meta).length
            ? ` ${JSON.stringify(meta)}`
            : "";
          return `${timestamp} ${level}: ${message}${metaStr}`;
        })
      );

const transports: winston.transport[] = [
  // `error`/`warn` go to stderr, `info`/`debug` to stdout — so log-shippers and
  // container runtimes can split severity by stream.
  new winston.transports.Console({
    format: consoleFormat,
    stderrLevels: ["error", "warn"],
  }),
];

// File rotation is opt-in via LOG_TO_FILE=true. Containerised production
// runs typically capture stdout via the Docker logging driver, so default
// stdout-only avoids EACCES when /app is read-only for the runtime user.
if (process.env.NODE_ENV === "production" && process.env.LOG_TO_FILE === "true") {
  transports.push(
    new DailyRotateFile({
      filename: "logs/app-%DATE%.log",
      datePattern: "YYYY-MM-DD",
      maxSize: "20m",
      maxFiles: "14d",
      zippedArchive: true,
      format: winston.format.combine(
        winston.format.timestamp(),
        contextFormat(),
        sanitizeFormat(),
        winston.format.json()
      ),
    }),
    new DailyRotateFile({
      filename: "logs/error-%DATE%.log",
      datePattern: "YYYY-MM-DD",
      level: "error",
      maxSize: "20m",
      maxFiles: "30d",
      zippedArchive: true,
      format: winston.format.combine(
        winston.format.timestamp(),
        contextFormat(),
        sanitizeFormat(),
        winston.format.json()
      ),
    })
  );
}

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || "info",
  defaultMeta: { service: LOG_SERVICE },
  transports,
});

export const log = {
  debug: (message: string, meta?: Record<string, unknown>) =>
    logger.debug(message, { ...meta }),
  info: (message: string, meta?: Record<string, unknown>) =>
    logger.info(message, { ...meta }),
  warn: (message: string, meta?: Record<string, unknown>) =>
    logger.warn(message, { ...meta }),
  error: (message: string, meta?: Record<string, unknown>) =>
    logger.error(message, { ...meta }),
  apiCall: (service: string, method: string, meta?: Record<string, unknown>) =>
    logger.info(`[${service}] ${method}`, { ...meta }),
  apiError: (
    service: string,
    method: string,
    error: unknown,
    meta?: Record<string, unknown>
  ) =>
    logger.error(`[${service}] ${method} failed`, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      ...meta,
    }),
  auth: (action: string, meta?: Record<string, unknown>) =>
    logger.info(`[Auth] ${action}`, { ...meta }),
};
