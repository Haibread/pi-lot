import { homedir } from "node:os";
import { join } from "node:path";

export interface ApiConfig {
  token: string;
  owner: string;
  host: string;
  port: number;
}

export interface Config {
  homeserverUrl: string;
  userId: string;
  password: string;
  allowedUsers: ReadonlySet<string>;
  allowedSpaces: string[];
  lobbyRoom?: string;
  piProvider: string;
  piModel: string;
  workspaceDir: string;
  sessionsDir: string;
  stateFile: string;
  heartbeatFile: string;
  statusDelayMs: number;
  logLevel: string;
  logFormat: "text" | "json";
  api?: ApiConfig;
}

type Env = Record<string, string | undefined>;

function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function required(env: Env, name: string): string {
  const value = optional(env, name);
  if (!value) {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
}

function seconds(env: Env, name: string, fallback: number): number {
  const value = optional(env, name);
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a number of seconds, got "${value}"`);
  }
  return parsed;
}

function logFormat(env: Env): "text" | "json" {
  const value = optional(env, "LOG_FORMAT") ?? "text";
  if (value !== "text" && value !== "json") {
    throw new Error(`LOG_FORMAT must be "text" or "json", got "${value}"`);
  }
  return value;
}

function port(env: Env, name: string, fallback: number): number {
  const value = optional(env, name);
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`${name} must be a port number, got "${value}"`);
  }
  return parsed;
}

// The API exists only with a token, and speaks for one allowed user.
function apiConfig(
  env: Env,
  allowedUsers: readonly string[],
): ApiConfig | undefined {
  const token = optional(env, "CORE_API_TOKEN");
  if (!token) {
    return undefined;
  }
  const owner = required(env, "CORE_API_OWNER");
  if (!allowedUsers.includes(owner)) {
    throw new Error("CORE_API_OWNER must be one of MATRIX_ALLOWED_USERS");
  }
  return {
    token,
    owner,
    host: optional(env, "CORE_API_HOST") ?? "127.0.0.1",
    port: port(env, "CORE_API_PORT", 8090),
  };
}

export function loadConfig(env: Env = process.env): Config {
  const allowedUsers = list(required(env, "MATRIX_ALLOWED_USERS"));

  return {
    homeserverUrl: required(env, "MATRIX_HOMESERVER_URL"),
    userId: required(env, "MATRIX_USER_ID"),
    password: required(env, "MATRIX_PASSWORD"),
    allowedUsers: new Set(allowedUsers),
    allowedSpaces: list(optional(env, "MATRIX_ALLOWED_SPACES")),
    lobbyRoom: optional(env, "MATRIX_LOBBY_ROOM"),
    piProvider: optional(env, "PI_PROVIDER") ?? "claude-bridge",
    piModel: optional(env, "PI_MODEL") ?? "claude-opus-5-5",
    workspaceDir: optional(env, "PI_WORKSPACE") ?? process.cwd(),
    sessionsDir:
      optional(env, "PI_SESSIONS_DIR") ??
      join(homedir(), ".pi-bot", "sessions"),
    stateFile:
      optional(env, "BOT_STATE_FILE") ??
      join(homedir(), ".pi-bot", "state", "bot.json"),
    heartbeatFile: optional(env, "HEARTBEAT_FILE") ?? "/tmp/pi-bot.heartbeat",
    statusDelayMs: seconds(env, "STATUS_DELAY_SECONDS", 20) * 1000,
    logLevel: optional(env, "LOG_LEVEL") ?? "info",
    logFormat: logFormat(env),
    api: apiConfig(env, allowedUsers),
  };
}
