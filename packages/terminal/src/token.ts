import { readFileSync, statSync } from "node:fs";

// The terminal's token, from PI_LOT_TERMINAL_TOKEN or from a file only its owner can read. An
// error never quotes the token.
export function readToken(
  env: Record<string, string | undefined>,
  file: string,
): { ok: true; token: string } | { ok: false; error: string } {
  const fromEnv = env.PI_LOT_TERMINAL_TOKEN?.trim();
  if (fromEnv) {
    return { ok: true, token: fromEnv };
  }
  let mode: number;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    return {
      ok: false,
      error: `No token: create one under Machines in the web interface and save it in ${file}.`,
    };
  }
  if (mode & 0o077) {
    return {
      ok: false,
      error: `${file} is readable by others (mode ${mode.toString(8)}); run chmod 600 ${file}.`,
    };
  }
  const token = readFileSync(file, "utf8").trim();
  return token === "" ? { ok: false, error: `${file} is empty.` } : { ok: true, token };
}
