import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecoveryLink, runRecover } from "../src/recovery.ts";
import { startStatusServer, statusSocketPath } from "../src/status.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-recovery-"));
  dirs.push(dir);
  return dir;
}

const noReport = () => {
  throw new Error("not asked");
};

function capture(stream: NodeJS.WriteStream): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const write = stream.write.bind(stream);
  stream.write = ((chunk: string) => {
    lines.push(chunk);
    return true;
  }) as typeof stream.write;
  return { lines, restore: () => (stream.write = write) };
}

describe("recover", () => {
  test("the socket issues a fresh link for each request, and only on POST", async () => {
    const path = statusSocketPath(stateDir());
    let issued = 0;
    const server = startStatusServer(
      path,
      noReport,
      () => `https://hub.example/#setup=t${++issued}`,
    );
    expect(await readRecoveryLink(path)).toBe("https://hub.example/#setup=t1");
    expect(await readRecoveryLink(path)).toBe("https://hub.example/#setup=t2");
    expect((await fetch("http://hub/recover", { unix: path })).status).toBe(404);
    await server.stop();
  });

  test("a socket started without recovery refuses it", async () => {
    const path = statusSocketPath(stateDir());
    const server = startStatusServer(path, noReport);
    await expect(readRecoveryLink(path)).rejects.toThrow("404");
    await server.stop();
  });

  test("the command prints the link of the hub in the state directory", async () => {
    const dir = stateDir();
    const server = startStatusServer(statusSocketPath(dir), noReport, () => "https://hub/#setup=x");
    const out = capture(process.stdout);
    try {
      expect(await runRecover(["--state-dir", dir], {})).toBe(0);
    } finally {
      out.restore();
    }
    expect(out.lines.join("")).toContain("within 15 minutes");
    expect(out.lines.join("")).toContain("  https://hub/#setup=x\n");
    await server.stop();
  });

  test("the command fails with a message when no hub answers", async () => {
    const err = capture(process.stderr);
    try {
      expect(await runRecover(["--state-dir", stateDir()], {})).toBe(1);
      expect(await runRecover(["--nope"], {})).toBe(2);
    } finally {
      err.restore();
    }
    expect(err.lines[0]).toContain("No hub answers");
  });
});
