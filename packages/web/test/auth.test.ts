import { describe, expect, test } from "bun:test";
import { setupTokenFromHash } from "../src/auth.tsx";

describe("setupTokenFromHash", () => {
  test("reads the token of a setup link", () => {
    expect(setupTokenFromHash("#setup=Ab9_-x")).toBe("Ab9_-x");
  });

  test("ignores any other fragment", () => {
    expect(setupTokenFromHash("")).toBeNull();
    expect(setupTokenFromHash("#setup=")).toBeNull();
    expect(setupTokenFromHash("#setup=a b")).toBeNull();
    expect(setupTokenFromHash("#chat")).toBeNull();
  });
});
