import { describe, expect, test } from "bun:test";
import { loadHubConfig } from "../src/config.ts";

const env = {
  PI_LOT_WORKER_TOKEN: "a-token-of-sixteen-chars",
  PI_LOT_MODEL: "anthropic/claude-sonnet-5-5",
};

describe("loadHubConfig", () => {
  test("listens on loopback by default", () => {
    expect(loadHubConfig([], env)).toMatchObject({
      kind: "config",
      config: { host: "127.0.0.1", port: 8484, model: "anthropic/claude-sonnet-5-5" },
    });
  });

  test("a flag wins over its environment variable", () => {
    expect(loadHubConfig(["--port", "9000"], { ...env, PI_LOT_PORT: "8000" })).toMatchObject({
      kind: "config",
      config: { port: 9000 },
    });
  });

  test("refuses a missing model or a model without a provider", () => {
    expect(loadHubConfig([], { ...env, PI_LOT_MODEL: undefined }).kind).toBe("error");
    expect(loadHubConfig(["--model", "sonnet"], env).kind).toBe("error");
  });

  test("refuses a short worker token", () => {
    expect(loadHubConfig([], { ...env, PI_LOT_WORKER_TOKEN: "short" }).kind).toBe("error");
  });

  test("the public URL defaults to localhost on the hub's port", () => {
    expect(loadHubConfig(["--port", "9000"], env)).toMatchObject({
      kind: "config",
      config: { publicUrl: "http://localhost:9000" },
    });
  });

  test("refuses a public URL whose host is an IP address, which passkeys cannot use", () => {
    expect(loadHubConfig(["--public-url", "http://127.0.0.1:8484"], env).kind).toBe("error");
    expect(loadHubConfig(["--public-url", "http://[::1]:8484"], env).kind).toBe("error");
    expect(loadHubConfig(["--public-url", "https://hub.example.org/"], env)).toMatchObject({
      kind: "config",
      config: { publicUrl: "https://hub.example.org" },
    });
  });
});
