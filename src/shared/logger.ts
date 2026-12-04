import log from "loglevel";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "silent";

const originalFactory = log.methodFactory;

// Prefix every line with level + ISO timestamp, keep all arguments (objects, errors).
log.methodFactory = (methodName, logLevel, loggerName) => {
  const raw = originalFactory(methodName, logLevel, loggerName);
  return (...args: unknown[]) => raw(`[${methodName.toUpperCase()} ${new Date().toISOString()}]`, ...args);
};
log.setLevel("info");

/** Call once at startup with the configured level. */
export function setupLogger(level: LogLevel): void {
  log.setLevel(level);
}

export const logger = log;
