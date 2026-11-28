import { describe, expect, test } from "bun:test";
import { recovering, setupTokenFromHash } from "../src/auth.tsx";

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

describe("recovering", () => {
  test("a setup link is a recovery link once a passkey exists, signed in or not", () => {
    const hash = "#setup=Ab9_-x";
    expect(recovering({ registered: true, authenticated: true }, hash)).toBe(true);
    expect(recovering({ registered: true, authenticated: false }, hash)).toBe(true);
    expect(recovering({ registered: false, authenticated: false }, hash)).toBe(false);
    expect(recovering({ registered: true, authenticated: true }, "#overview")).toBe(false);
  });
});
