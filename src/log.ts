import { type Logger, pino } from "pino";

export type { Logger };

export function createLogger(level: string, format: "text" | "json"): Logger {
  if (format === "json") {
    return pino({ level });
  }
  return pino({
    level,
    transport: {
      target: "pino-pretty",
      options: {
        singleLine: true,
        translateTime: "SYS:standard",
        ignore: "pid,hostname",
      },
    },
  });
}
