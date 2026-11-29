#!/usr/bin/env bun
import { loadTerminalConfig, terminalUrl, USAGE } from "./config.ts";
import { run } from "./run.ts";
import { readToken } from "./token.ts";

const result = loadTerminalConfig(Bun.argv.slice(2), process.env);
if (result.kind === "help") {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
if (result.kind === "error") {
  process.stderr.write(`${result.message}\n\n${USAGE}\n`);
  process.exit(2);
}
const { config, command } = result;
const token = config.noToken
  ? { ok: true as const, token: null }
  : readToken(process.env, config.tokenFile);
if (!token.ok) {
  process.stderr.write(`${token.error}\n`);
  process.exit(2);
}
const code = await run({
  url: terminalUrl(config.publicUrl),
  token: token.token,
  command,
  delivery: config.delivery,
  input: console,
  write: (line) => process.stdout.write(`${line}\n`),
});
process.exit(code);
