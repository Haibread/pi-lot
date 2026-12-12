import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

const base = {
  MATRIX_HOMESERVER_URL: "http://synapse:8008",
  MATRIX_USER_ID: "@pi:localhost",
  MATRIX_PASSWORD: "secret",
  MATRIX_ALLOWED_USERS: " @admin:localhost , @bob:localhost ,",
};

describe("loadConfig", () => {
  it("parses the allowlist and defaults the log level", () => {
    const config = loadConfig(base);
    expect([...config.allowedUsers]).toEqual([
      "@admin:localhost",
      "@bob:localhost",
    ]);
    expect(config.logLevel).toBe("info");
  });

  it("reads the allowlisted spaces, none by default", () => {
    expect(loadConfig(base).allowedSpaces).toEqual([]);
    expect(
      loadConfig({
        ...base,
        MATRIX_ALLOWED_SPACES: "!abc:localhost, #team:localhost",
      }).allowedSpaces,
    ).toEqual(["!abc:localhost", "#team:localhost"]);
  });

  it("reads the status delay in seconds", () => {
    expect(loadConfig(base).statusDelayMs).toBe(20_000);
    expect(
      loadConfig({ ...base, STATUS_DELAY_SECONDS: "5" }).statusDelayMs,
    ).toBe(5_000);
    expect(() => loadConfig({ ...base, STATUS_DELAY_SECONDS: "soon" })).toThrow(
      "STATUS_DELAY_SECONDS",
    );
  });

  it("enables the API only with a token, for an allowed owner", () => {
    expect(loadConfig(base).api).toBeUndefined();
    const api = {
      ...base,
      CORE_API_TOKEN: "t0ken",
      CORE_API_OWNER: "@bob:localhost",
    };
    expect(loadConfig(api).api).toEqual({
      token: "t0ken",
      owner: "@bob:localhost",
      host: "127.0.0.1",
      port: 8090,
    });
    expect(
      loadConfig({ ...api, CORE_API_HOST: "0.0.0.0", CORE_API_PORT: "9000" })
        .api,
    ).toMatchObject({ host: "0.0.0.0", port: 9000 });
    expect(() => loadConfig({ ...api, CORE_API_OWNER: "" })).toThrow(
      "CORE_API_OWNER",
    );
    expect(() =>
      loadConfig({ ...api, CORE_API_OWNER: "@mallory:localhost" }),
    ).toThrow("MATRIX_ALLOWED_USERS");
    expect(() => loadConfig({ ...api, CORE_API_PORT: "http" })).toThrow(
      "CORE_API_PORT",
    );
  });

  it("rejects a missing required variable", () => {
    expect(() => loadConfig({ ...base, MATRIX_PASSWORD: "" })).toThrow(
      "MATRIX_PASSWORD",
    );
  });
});
