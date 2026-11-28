import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { RECOVERY_TTL_MS } from "./auth.ts";
import { defaultStateDir } from "./config.ts";
import { statusSocketPath } from "./status.ts";

export async function readRecoveryLink(path: string): Promise<string> {
  const response = await fetch("http://hub/recover", { method: "POST", unix: path });
  if (!response.ok) {
    throw new Error(`the hub answered ${response.status}`);
  }
  return ((await response.json()) as { url: string }).url;
}

export function formatRecovery(url: string): string {
  return [
    `Open this link within ${RECOVERY_TTL_MS / 60_000} minutes to register a new passkey.`,
    "It works once, and signs out every browser.",
    "",
    `  ${url}`,
  ].join("\n");
}

// `pi-lot-hub recover [--state-dir <dir>]`: returns the exit code.
export async function runRecover(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  let stateDir: string;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "state-dir": { type: "string" } },
      strict: true,
    });
    stateDir = resolve(values["state-dir"] ?? env.PI_LOT_STATE_DIR ?? defaultStateDir(env));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const path = statusSocketPath(stateDir);
  try {
    process.stdout.write(`${formatRecovery(await readRecoveryLink(path))}\n`);
    return 0;
  } catch {
    process.stderr.write(`No hub answers on ${path}: is it running with this state directory?\n`);
    return 1;
  }
}
