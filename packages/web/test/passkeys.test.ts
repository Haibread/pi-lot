import { describe, expect, test } from "bun:test";
import { passkeyTime, shortId } from "../src/passkeys.tsx";

describe("passkeyTime", () => {
  const now = new Date(2026, 10, 28, 18, 0);

  test("shows the time for today and the date before", () => {
    expect(passkeyTime(new Date(2026, 10, 28, 9, 4).getTime(), now)).toBe("today 09:04");
    expect(passkeyTime(new Date(2026, 9, 2, 23, 59).getTime(), now)).toBe("2026-10-02");
  });

  test("says never for a passkey not used since it was added", () => {
    expect(passkeyTime(null, now)).toBe("never");
  });
});

test("shortId keeps the first eight characters, as the hub logs them", () => {
  expect(shortId("Xk3fQ9aLmore")).toBe("Xk3fQ9aL");
});
