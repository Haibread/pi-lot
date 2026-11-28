import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolvePiBin, writePiWrapper } from "../src/pi-wrapper.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-lot-wrapper-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function printArgs(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "pi");
  writeFileSync(path, '#!/bin/sh\nfor arg in "$@"; do echo "[$arg]"; done\n', { mode: 0o755 });
  return path;
}

describe("the pi wrapper", () => {
  test("runs the real pi with the extension, then the caller's arguments", () => {
    const real = printArgs(join(root, "it's real"));
    const extension = join(root, "ext 'quoted'.ts");
    const wrapper = writePiWrapper({
      dir: join(root, "bin"),
      piBin: real,
      extensionPath: extension,
    });
    const run = Bun.spawnSync([wrapper, "-p", "two words", "$HOME"]);
    expect(run.stdout.toString().trim().split("\n")).toEqual([
      "[-e]",
      `[${extension}]`,
      "[--no-approve]",
      "[-p]",
      "[two words]",
      "[$HOME]",
    ]);
  });

  test("resolves a bare name on the PATH, skipping its own directory", () => {
    const bin = join(root, "bin");
    const real = printArgs(join(root, "real"));
    printArgs(bin);
    expect(resolvePiBin("pi", bin, [bin, join(root, "real")].join(delimiter))).toBe(real);
    expect(() => resolvePiBin("pi", bin, bin)).toThrow("pi is not on the PATH");
  });
});
