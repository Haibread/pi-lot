import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_VERSION } from "../src/pi.ts";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function startupLog(reportedVersion: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-version-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const pi = join(dir, "pi");
  writeFileSync(pi, `#!/bin/sh\necho ${reportedVersion}\n`);
  chmodSync(pi, 0o755);
  const proc = Bun.spawn(
    [
      "bun",
      MAIN,
      "--hub-url",
      "ws://127.0.0.1:9/worker",
      "--allowed-dirs",
      dir,
      "--pi-bin",
      pi,
      "--state-dir",
      join(dir, "state"),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  cleanups.push(() => proc.kill());
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of proc.stderr) {
    text += decoder.decode(chunk);
    if (text.includes("worker.identity")) {
      break;
    }
  }
  return text;
}

describe("the Pi version check at startup", () => {
  test("warns when pi reports another version than the one pinned", async () => {
    const text = await startupLog("0.0.1");
    expect(text).toContain("worker.pi_version_mismatch");
    expect(text).toContain(PI_VERSION);
  });

  test("stays quiet when pi reports the pinned version", async () => {
    const text = await startupLog(PI_VERSION);
    expect(text).not.toContain("worker.pi_version_mismatch");
  });
});
