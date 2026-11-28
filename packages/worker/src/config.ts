import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const LogLevel = z.enum(["trace", "debug", "info", "warning", "error", "fatal"]);
const LogFormat = z.enum(["text", "json"]);

export const WorkerConfig = z.object({
  hubUrl: z.url({ protocol: /^wss?$/ }),
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, {
      message: "letters, digits, dots, dashes and underscores",
    }),
  allowedDirs: z.array(z.string().min(1)).min(1),
  piBin: z.string().min(1),
  worktreeDir: z.string().min(1),
  stateDir: z.string().min(1),
  drainTimeoutSeconds: z.coerce.number().int().nonnegative(),
  logLevel: LogLevel,
  logFormat: LogFormat,
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

export const USAGE = `Usage: pi-lot-worker [options]

Options (each one also reads the environment variable in brackets):
  --hub-url <url>         WebSocket URL of the hub's worker endpoint [PI_LOT_HUB_URL]
  --name <name>           Name this workstation announces (default: hostname) [PI_LOT_WORKER_NAME]
  --allowed-dirs <dirs>   Comma-separated directories sessions may run in [PI_LOT_ALLOWED_DIRS]
  --pi-bin <path>         Pi binary to launch (default: pi) [PI_LOT_PI_BIN]
  --worktree-dir <dir>    Where sessions get their git worktrees
                          (default: $XDG_CACHE_HOME/pi-lot/worktrees) [PI_LOT_WORKTREE_DIR]
  --state-dir <dir>       Where the workstation keeps its key, database and pi wrapper
                          (default: $XDG_STATE_HOME/pi-lot-worker) [PI_LOT_WORKER_STATE_DIR]
  --drain-timeout <s>     On SIGTERM, how long to let running turns finish (default: 120)
                          [PI_LOT_DRAIN_TIMEOUT]
  --log-level <level>     trace, debug, info, warning, error or fatal (default: info) [PI_LOT_LOG_LEVEL]
  --log-format <format>   text or json (default: text) [PI_LOT_LOG_FORMAT]
  -h, --help              Show this help`;

export type ConfigResult =
  | { kind: "config"; config: WorkerConfig }
  | { kind: "help" }
  | { kind: "error"; message: string };

export function loadWorkerConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): ConfigResult {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "hub-url": { type: "string" },
        name: { type: "string" },
        "allowed-dirs": { type: "string" },
        "pi-bin": { type: "string" },
        "worktree-dir": { type: "string" },
        "state-dir": { type: "string" },
        "drain-timeout": { type: "string" },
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
  const dirs = flag("allowed-dirs") ?? env.PI_LOT_ALLOWED_DIRS;
  const parsed = WorkerConfig.safeParse({
    hubUrl: flag("hub-url") ?? env.PI_LOT_HUB_URL,
    name: flag("name") ?? env.PI_LOT_WORKER_NAME ?? hostname(),
    allowedDirs: dirs
      ?.split(",")
      .map((dir) => dir.trim())
      .filter((dir) => dir.length > 0)
      .map((dir) => resolve(dir)),
    piBin: flag("pi-bin") ?? env.PI_LOT_PI_BIN ?? "pi",
    worktreeDir: resolve(
      flag("worktree-dir") ??
        env.PI_LOT_WORKTREE_DIR ??
        join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-lot", "worktrees"),
    ),
    stateDir: resolve(
      flag("state-dir") ??
        env.PI_LOT_WORKER_STATE_DIR ??
        join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-lot-worker"),
    ),
    drainTimeoutSeconds: flag("drain-timeout") ?? env.PI_LOT_DRAIN_TIMEOUT ?? "120",
    logLevel: flag("log-level") ?? env.PI_LOT_LOG_LEVEL ?? "info",
    logFormat: flag("log-format") ?? env.PI_LOT_LOG_FORMAT ?? "text",
  });
  if (!parsed.success) {
    return { kind: "error", message: z.prettifyError(parsed.error) };
  }
  return { kind: "config", config: parsed.data };
}
