import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

// Plain http would send the token in clear: only a hub on this machine may be reached so.
export function loopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export const TerminalConfig = z.object({
  publicUrl: z
    .url({ protocol: /^https?$/ })
    .refine((url) => url.startsWith("https:") || loopback(new URL(url).hostname), {
      message: "use https: plain http is allowed for localhost only",
    }),
  tokenFile: z.string().min(1),
  delivery: z.enum(["steer", "followUp"]),
});
export type TerminalConfig = z.infer<typeof TerminalConfig>;

export type Command =
  | { kind: "list" }
  | { kind: "follow"; sessionId: string }
  | { kind: "proposals" }
  | { kind: "apply"; id: string };

export const USAGE = `Usage: pi-lot-terminal list [options]
       pi-lot-terminal follow <session> [options]
       pi-lot-terminal proposals [options]
       pi-lot-terminal apply <proposal> [options]

list prints the hub's sessions. follow shows what a session does as it runs, and sends it each
line you type. proposals prints the changes the hub proposes, with their diff. apply shows one
and applies it once you type yes; a change that takes a passkey is applied in the web interface.

Options (each one also reads the environment variable in brackets):
  --public-url <url>      The hub's address, as the browser opens it [PI_LOT_PUBLIC_URL]
  --token-file <file>     File holding the terminal token, readable by you only
                          (default: $XDG_CONFIG_HOME/pi-lot/terminal-token)
                          [PI_LOT_TERMINAL_TOKEN_FILE]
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
  } else if (name === "follow" && sessionId !== undefined && rest.length === 0) {
    command = { kind: "follow", sessionId };
  } else if (name === "proposals" && sessionId === undefined) {
    command = { kind: "proposals" };
  } else if (name === "apply" && sessionId !== undefined && rest.length === 0) {
    command = { kind: "apply", id: sessionId };
  } else {
    return {
      kind: "error",
      message: "Expected `list`, `follow <session>`, `proposals` or `apply <proposal>`.",
    };
  }
  const config = TerminalConfig.safeParse({
    publicUrl: values["public-url"] ?? env.PI_LOT_PUBLIC_URL,
    tokenFile: resolve(
      values["token-file"] ??
        env.PI_LOT_TERMINAL_TOKEN_FILE ??
        join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pi-lot", "terminal-token"),
    ),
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
