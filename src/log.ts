export type LogLevel = "info" | "warn" | "error";

function now(): string {
  return new Date().toISOString();
}

function log(level: LogLevel, message: string, detail?: string): void {
  const prefix = level === "info" ? "INFO" : level === "warn" ? "WARN" : "ERR";
  if (detail) {
    console.log(`[${now()}] [${prefix}] ${message}\n  ${detail}`);
  } else {
    console.log(`[${now()}] [${prefix}] ${message}`);
  }
}

export function logInfo(message: string, detail?: string): void {
  log("info", message, detail);
}

export function logWarn(message: string, detail?: string): void {
  log("warn", message, detail);
}

export function logError(message: string, detail?: string): void {
  log("error", message, detail);
}
