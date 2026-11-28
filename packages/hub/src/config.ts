import { parseArgs } from "node:util";
import { z } from "zod";

const LogLevel = z.enum(["trace", "debug", "info", "warning", "error", "fatal"]);
const LogFormat = z.enum(["text", "json"]);

export const HubConfig = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().min(0).max(65535),
  workerToken: z.string().min(16),
  model: z.string().regex(/^[^/]+\/.+$/, "expected <provider>/<model id>"),
  logLevel: LogLevel,
  logFormat: LogFormat,
});
export type HubConfig = z.infer<typeof HubConfig>;

export const USAGE = `Usage: pi-lot-hub [options]

Options (each one also reads the environment variable in brackets):
  --host <host>           Address to listen on (default: 127.0.0.1) [PI_LOT_HOST]
  --port <port>           Port to listen on (default: 8484) [PI_LOT_PORT]
  --model <provider/id>   Model of the hub session, as Pi names it (required) [PI_LOT_MODEL]
  --log-level <level>     trace, debug, info, warning, error or fatal (default: info) [PI_LOT_LOG_LEVEL]
  --log-format <format>   text or json (default: text) [PI_LOT_LOG_FORMAT]
  -h, --help              Show this help

The shared secret workers present is read from PI_LOT_WORKER_TOKEN only.`;

export type ConfigResult =
  | { kind: "config"; config: HubConfig }
  | { kind: "help" }
  | { kind: "error"; message: string };

export function loadHubConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): ConfigResult {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        model: { type: "string" },
        "log-level": { type: "string" },
        "log-format": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  if (values.help) {
    return { kind: "help" };
  }
  const flag = (key: string): string | undefined => {
    const value = values[key];
    return typeof value === "string" ? value : undefined;
  };
  const parsed = HubConfig.safeParse({
    host: flag("host") ?? env.PI_LOT_HOST ?? "127.0.0.1",
    port: flag("port") ?? env.PI_LOT_PORT ?? "8484",
    workerToken: env.PI_LOT_WORKER_TOKEN,
    model: flag("model") ?? env.PI_LOT_MODEL,
    logLevel: flag("log-level") ?? env.PI_LOT_LOG_LEVEL ?? "info",
    logFormat: flag("log-format") ?? env.PI_LOT_LOG_FORMAT ?? "text",
  });
  if (!parsed.success) {
    return { kind: "error", message: z.prettifyError(parsed.error) };
  }
  return { kind: "config", config: parsed.data };
}
