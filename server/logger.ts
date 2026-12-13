/**
 * Strukturované logování do stdout – v Dockeru ho sbírá Docker logging driver.
 * Bez externí závislosti, snadno nahraditelné libovolným log shipperem.
 */
import { env } from "./config";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = ORDER[(env.logLevel as Level) in ORDER ? (env.logLevel as Level) : "info"];

function emit(level: Level, message: string, fields?: Record<string, unknown>) {
  if (ORDER[level] < threshold) return;
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: process.env.RBOARD_SERVICE ?? "rboard-api",
    msg: message,
    ...fields,
  };
  const text = JSON.stringify(line);
  if (level === "error") console.error(text);
  else if (level === "warn") console.warn(text);
  else console.log(text);
}

export const log = {
  debug: (message: string, fields?: Record<string, unknown>) => emit("debug", message, fields),
  info: (message: string, fields?: Record<string, unknown>) => emit("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => emit("warn", message, fields),
  error: (message: string, fields?: Record<string, unknown>) => emit("error", message, fields),
};

/** HTTP middleware: jedno log entry na request s trváním a stavem. */
export function requestLogger() {
  return (req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
    const started = Date.now();
    res.on("finish", () => {
      const duration = Date.now() - started;
      const level: Level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
      emit(level, "request", {
        method: req.method,
        path: req.originalUrl.split("?")[0],
        status: res.statusCode,
        ms: duration,
        user: req.user?.role ?? "anonymous",
      });
    });
    next();
  };
}
