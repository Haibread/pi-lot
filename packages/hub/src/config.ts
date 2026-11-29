import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MISTRAL_DEFAULTS } from "./speech.ts";

const LogLevel = z.enum(["trace", "debug", "info", "warning", "error", "fatal"]);
const LogFormat = z.enum(["text", "json"]);

// Without authentication, anyone who reaches the hub runs commands on the workstations: the
// hub then listens on, and is opened from, this machine only.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const LOOPBACK_URL_HOSTS = new Set(["localhost", "127.0.0.1"]);

export const HubConfig = z
  .object({
    host: z.string().min(1),
    port: z.coerce.number().int().min(0).max(65535),
    model: z.string().regex(/^[^/]+\/.+$/, "expected <provider>/<model id>"),
    publicUrl: z.url({ protocol: /^https?$/ }),
    stateDir: z.string().min(1),
    logLevel: LogLevel,
    logFormat: LogFormat,
    discordOwnerId: z
      .string()
      .regex(/^\d{17,20}$/, "expected a Discord user id")
      .optional(),
    discordChannelIds: z
      .array(z.string().regex(/^\d{17,20}$/, "expected Discord channel ids"))
      .optional(),
    transcriptionModel: z.string().min(1),
    speechModel: z.string().min(1),
    speechVoice: z.string().min(1),
    devNoAuth: z.stringbool(),
    providerExtensions: z.array(z.string().min(1)),
    // Null when no extension is loaded.
    claudeConfigDir: z.string().min(1).nullable(),
  })
  .superRefine((config, context) => {
    if (!URL.canParse(config.publicUrl)) {
      return;
    }
    const url = new URL(config.publicUrl);
    if (!config.devNoAuth) {
      if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) {
        context.addIssue({
          code: "custom",
          path: ["publicUrl"],
          message: "passkeys need a host name, not an IP address: use localhost or a domain",
        });
      }
      return;
    }
    if (!LOOPBACK_HOSTS.has(config.host)) {
      context.addIssue({
        code: "custom",
        path: ["host"],
        message: "--dev-no-auth listens on a loopback address only: 127.0.0.1 or ::1",
      });
    }
    if (url.protocol !== "http:" || !LOOPBACK_URL_HOSTS.has(url.hostname)) {
      context.addIssue({
        code: "custom",
        path: ["publicUrl"],
        message: "--dev-no-auth takes a public URL on http://localhost or http://127.0.0.1 only",
      });
    }
  });

type SpeechKeys = "transcriptionModel" | "speechModel" | "speechVoice";

export interface VoiceConfig {
  apiKey: string;
  transcriptionModel: string;
  speechModel: string;
  voice: string;
}

export type HubConfig = Omit<
  z.infer<typeof HubConfig>,
  "discordOwnerId" | "discordChannelIds" | SpeechKeys
> & {
  discord: { token: string; ownerId: string; channelIds: string[] } | null;
  // Null without PI_LOT_MISTRAL_API_KEY: voice messages are then answered with a notice.
  voice: VoiceConfig | null;
};

export function defaultStateDir(env: Record<string, string | undefined>): string {
  return join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-lot");
}

export const USAGE = `Usage: pi-lot-hub [options]

Options (each one also reads the environment variable in brackets):
  --host <host>           Address to listen on (default: 127.0.0.1) [PI_LOT_HOST]
  --port <port>           Port to listen on (default: 8484) [PI_LOT_PORT]
  --model <provider/id>   Model of the hub session, as Pi names it (required) [PI_LOT_MODEL]
  --public-url <url>      URL the browser opens; passkeys are bound to its host name
                          (default: http://localhost:<port>) [PI_LOT_PUBLIC_URL]
  --state-dir <dir>       Where the hub keeps its database
                          (default: $XDG_STATE_HOME/pi-lot) [PI_LOT_STATE_DIR]
  --log-level <level>     trace, debug, info, warning, error or fatal (default: info) [PI_LOT_LOG_LEVEL]
  --log-format <format>   text or json (default: text) [PI_LOT_LOG_FORMAT]
  --dev-no-auth           For development: no passkey in the web interface, no token in the
                          terminal, so any program on this machine drives the hub; needs a
                          loopback --host, a localhost --public-url and a --state-dir
                          other than the default [PI_LOT_DEV_NO_AUTH]
  --discord-owner-id <id> The only Discord user the hub answers; needs
                          PI_LOT_DISCORD_TOKEN [PI_LOT_DISCORD_OWNER_ID]
  --discord-channel-ids <ids>
                          Comma-separated server channels the hub answers in, besides
                          direct messages (default: none) [PI_LOT_DISCORD_CHANNEL_IDS]
  --transcription-model <id>
                          Mistral model that transcribes voice messages
                          (default: ${MISTRAL_DEFAULTS.transcriptionModel}) [PI_LOT_TRANSCRIPTION_MODEL]
  --speech-model <id>     Mistral model that speaks the replies to them
                          (default: ${MISTRAL_DEFAULTS.speechModel}) [PI_LOT_SPEECH_MODEL]
  --speech-voice <id>     Mistral voice of those replies
                          (default: ${MISTRAL_DEFAULTS.voice}) [PI_LOT_SPEECH_VOICE]
  --provider-extension <path>
                          Pi extension the hub takes model providers from, and nothing
                          else; repeatable, comma-separated in the variable (default: none)
                          [PI_LOT_PROVIDER_EXTENSIONS]
  -h, --help              Show this help

The Discord bot token is read from PI_LOT_DISCORD_TOKEN only, never from a flag, and the Mistral
API key that turns voice messages on from PI_LOT_MISTRAL_API_KEY only.`;

export type ConfigResult =
  | { kind: "config"; config: HubConfig }
  | { kind: "help" }
  | { kind: "error"; message: string };

export function loadHubConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): ConfigResult {
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        model: { type: "string" },
        "public-url": { type: "string" },
        "state-dir": { type: "string" },
        "log-level": { type: "string" },
        "log-format": { type: "string" },
        "discord-owner-id": { type: "string" },
        "discord-channel-ids": { type: "string" },
        "transcription-model": { type: "string" },
        "speech-model": { type: "string" },
        "speech-voice": { type: "string" },
        "dev-no-auth": { type: "boolean" },
        "provider-extension": { type: "string", multiple: true },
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
  const extensionFlags = values["provider-extension"];
  const providerExtensions = (
    (Array.isArray(extensionFlags) ? extensionFlags : undefined) ??
    env.PI_LOT_PROVIDER_EXTENSIONS?.split(",")
      .map((path) => path.trim())
      .filter((path) => path !== "") ??
    []
  ).map((path) => resolve(path));
  const stateDir = resolve(flag("state-dir") ?? env.PI_LOT_STATE_DIR ?? defaultStateDir(env));
  const port = flag("port") ?? env.PI_LOT_PORT ?? "8484";
  const parsed = HubConfig.safeParse({
    host: flag("host") ?? env.PI_LOT_HOST ?? "127.0.0.1",
    port,
    model: flag("model") ?? env.PI_LOT_MODEL,
    publicUrl: (flag("public-url") ?? env.PI_LOT_PUBLIC_URL ?? `http://localhost:${port}`).replace(
      /\/$/,
      "",
    ),
    stateDir,
    logLevel: flag("log-level") ?? env.PI_LOT_LOG_LEVEL ?? "info",
    logFormat: flag("log-format") ?? env.PI_LOT_LOG_FORMAT ?? "text",
    discordOwnerId: flag("discord-owner-id") ?? env.PI_LOT_DISCORD_OWNER_ID,
    discordChannelIds: (flag("discord-channel-ids") ?? env.PI_LOT_DISCORD_CHANNEL_IDS)
      ?.split(",")
      .map((id) => id.trim())
      .filter((id) => id !== ""),
    transcriptionModel:
      flag("transcription-model") ??
      env.PI_LOT_TRANSCRIPTION_MODEL ??
      MISTRAL_DEFAULTS.transcriptionModel,
    speechModel: flag("speech-model") ?? env.PI_LOT_SPEECH_MODEL ?? MISTRAL_DEFAULTS.speechModel,
    speechVoice: flag("speech-voice") ?? env.PI_LOT_SPEECH_VOICE ?? MISTRAL_DEFAULTS.voice,
    devNoAuth: values["dev-no-auth"] === true ? "true" : (env.PI_LOT_DEV_NO_AUTH ?? "false"),
    providerExtensions,
    claudeConfigDir: providerExtensions.length === 0 ? null : join(stateDir, "claude-code"),
  });
  if (!parsed.success) {
    return { kind: "error", message: z.prettifyError(parsed.error) };
  }
  // A PI_LOT_DEV_NO_AUTH left exported must not turn off the passkeys of the hub kept in the
  // default state directory.
  if (parsed.data.devNoAuth && parsed.data.stateDir === resolve(defaultStateDir(env))) {
    return {
      kind: "error",
      message: "--dev-no-auth takes a --state-dir of its own, never the default one",
    };
  }
  // The token stays out of the schema, so no validation message can ever print it.
  const token = env.PI_LOT_DISCORD_TOKEN ?? "";
  const apiKey = env.PI_LOT_MISTRAL_API_KEY ?? "";
  const {
    discordOwnerId,
    discordChannelIds,
    transcriptionModel,
    speechModel,
    speechVoice,
    ...rest
  } = parsed.data;
  if (
    (token === "") !== (discordOwnerId === undefined) ||
    (token === "" && discordChannelIds !== undefined)
  ) {
    return {
      kind: "error",
      message:
        "PI_LOT_DISCORD_TOKEN and PI_LOT_DISCORD_OWNER_ID are set together, or not at all; PI_LOT_DISCORD_CHANNEL_IDS needs both",
    };
  }
  return {
    kind: "config",
    config: {
      ...rest,
      discord: discordOwnerId
        ? { token, ownerId: discordOwnerId, channelIds: discordChannelIds ?? [] }
        : null,
      voice: apiKey === "" ? null : { apiKey, transcriptionModel, speechModel, voice: speechVoice },
    },
  };
}
