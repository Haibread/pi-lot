import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToken } from "../src/token.ts";

const SECRET = "pilot_t_secret-value";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tokenFile(mode: number, content = `${SECRET}\n`): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-terminal-"));
  dirs.push(dir);
  const file = join(dir, "terminal-token");
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
}

describe("terminal token", () => {
  test("reads a file only its owner can read", () => {
    expect(readToken({}, tokenFile(0o600))).toEqual({ ok: true, token: SECRET });
  });

  test("refuses a file others can read, without quoting it", () => {
    const result = readToken({}, tokenFile(0o644));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("chmod 600") });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test("takes the environment variable before the file", () => {
    expect(readToken({ PI_LOT_TERMINAL_TOKEN: "pilot_t_env" }, tokenFile(0o644))).toEqual({
      ok: true,
      token: "pilot_t_env",
    });
  });

  test("says where to put a token when there is none", () => {
    expect(readToken({}, "/nonexistent/terminal-token")).toMatchObject({
      ok: false,
      error: expect.stringContaining("Machines"),
    });
    expect(readToken({}, tokenFile(0o600, "\n"))).toMatchObject({ ok: false });
  });
});
