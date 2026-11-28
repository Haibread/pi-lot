// The `pi` that sessions find first on their PATH: it runs the real binary with the interception
// extension, so a Pi process a session starts itself (a sub-agent, `pi -p` from bash) is gated too.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

export function extensionArgs(extensionPath: string): string[] {
  return ["-e", extensionPath, "--no-approve"];
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// Resolves a bare name on PATH, leaving out `dir` so the wrapper never execs itself when the
// worker runs from inside a session.
export function resolvePiBin(bin: string, dir: string, path = process.env.PATH ?? ""): string {
  if (bin.includes("/")) {
    return resolve(bin);
  }
  const searched = path
    .split(delimiter)
    .filter((entry) => entry.length > 0 && resolve(entry) !== resolve(dir))
    .join(delimiter);
  const found = Bun.which(bin, { PATH: searched });
  if (found === null) {
    throw new Error(`${bin} is not on the PATH`);
  }
  return found;
}

export function writePiWrapper(options: {
  dir: string;
  piBin: string;
  extensionPath: string;
}): string {
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const path = join(options.dir, "pi");
  const command = [
    resolvePiBin(options.piBin, options.dir),
    ...extensionArgs(options.extensionPath),
  ].map(shellQuote);
  writeFileSync(path, `#!/bin/sh\nexec ${command.join(" ")} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}
