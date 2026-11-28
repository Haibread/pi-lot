import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pinnedPiVersion, samePiVersion } from "../src/pi.ts";

describe("pinnedPiVersion", () => {
  test("reads the version from the package that holds the entry file", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-lot-pin-"));
    try {
      mkdirSync(join(root, "dist"));
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "9.8.7" }),
      );
      expect(pinnedPiVersion(pathToFileURL(join(root, "dist", "index.js")).href)).toBe("9.8.7");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("samePiVersion", () => {
  test("ignores a leading v and surrounding whitespace", () => {
    expect(samePiVersion("v1.7.0\n", "1.7.0")).toBe(true);
    expect(samePiVersion("1.6.0", "1.7.0")).toBe(false);
  });
});
