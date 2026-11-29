import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

// Plain http would send the token in clear: only a hub on this machine may be reached so.
export function loopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export const TerminalConfig = z
  .object({
    publicUrl: z
      .url({ protocol: /^https?$/ })
      .refine((url) => url.startsWith("https:") || loopback(new URL(url).hostname), {
        message: "use https: plain http is allowed for localhost only",
      }),
    tokenFile: z.string().min(1),
    noToken: z.stringbool(),
    delivery: z.enum(["steer", "followUp"]),
  })
  .refine((config) => !config.noToken || loopback(URL.parse(config.publicUrl)?.hostname ?? ""), {
    path: ["noToken"],
    message: "--no-token reaches a hub on this machine only",
  });
export type TerminalConfig = z.infer<typeof TerminalConfig>;

export type Command = { kind: "list" } | { kind: "follow"; sessionId: string } | { kind: "chat" };

export const USAGE = `Usage: pi-lot-terminal list [options]
       pi-lot-terminal follow <session> [options]
       pi-lot-terminal chat [options]

list prints the hub's sessions. follow shows what a session does as it runs, and sends it each
line you type. chat sends each line you type to the hub, as the web chat does, and prints its
replies and notices.

Options (each one also reads the environment variable in brackets):
  --public-url <url>      The hub's address, as the browser opens it [PI_LOT_PUBLIC_URL]
  --token-file <file>     File holding the terminal token, readable by you only
                          (default: $XDG_CONFIG_HOME/pi-lot/terminal-token)
                          [PI_LOT_TERMINAL_TOKEN_FILE]
  --no-token              Connect with no token, to a hub on this machine that runs with
                          --dev-no-auth [PI_LOT_TERMINAL_NO_TOKEN]
  --follow-up             Deliver each line when the session settles, not after its
                          current tool calls
  -h, --help              Show this help

The token is created under Machines in the web interface. PI_LOT_TERMINAL_TOKEN, when set, is
used instead of the file; no flag takes it.`;

export type ConfigResult =
  | { kind: "config"; config: TerminalConfig; command: Command }
  | { kind: "help" }
  | { kind: "error"; message: string };

const OPTIONS = {
  "public-url": { type: "string" },
  "token-file": { type: "string" },
  "no-token": { type: "boolean" },
  "follow-up": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export function loadTerminalConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): ConfigResult {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) {
    return { kind: "help" };
  }
  const [name, sessionId, ...rest] = positionals;
  let command: Command;
  if (name === "list" && sessionId === undefined) {
    command = { kind: "list" };
  } else if (name === "chat" && sessionId === undefined) {
    command = { kind: "chat" };
  } else if (name === "follow" && sessionId !== undefined && rest.length === 0) {
    command = { kind: "follow", sessionId };
  } else {
    return { kind: "error", message: "Expected `list`, `follow <session>` or `chat`." };
  }
  const config = TerminalConfig.safeParse({
    publicUrl: values["public-url"] ?? env.PI_LOT_PUBLIC_URL,
    tokenFile: resolve(
      values["token-file"] ??
        env.PI_LOT_TERMINAL_TOKEN_FILE ??
        join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pi-lot", "terminal-token"),
    ),
    noToken: values["no-token"] ? "true" : (env.PI_LOT_TERMINAL_NO_TOKEN ?? "false"),
    delivery: values["follow-up"] ? "followUp" : "steer",
  });
  if (!config.success) {
    return { kind: "error", message: z.prettifyError(config.error) };
  }
  return { kind: "config", config: config.data, command };
}

// The hub's terminal endpoint, on the same origin as the web interface.
export function terminalUrl(publicUrl: string): string {
  const url = new URL("/terminal", publicUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
