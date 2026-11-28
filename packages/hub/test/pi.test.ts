import { expect, test } from "bun:test";
import pkg from "../package.json" with { type: "json" };
import { PI_VERSION } from "../src/pi.ts";

test("the reference Pi version is the one the hub is pinned to", () => {
  expect(PI_VERSION).toBe(pkg.dependencies["@earendil-works/pi-coding-agent"]);
});
