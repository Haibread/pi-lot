import { describe, expect, test } from "bun:test";
import { loadWorkerConfig } from "../src/config.ts";

const env = {
  PI_LOT_HUB_URL: "wss://hub.example/worker",
  PI_LOT_ALLOWED_DIRS: "/srv/repos, /tmp/scratch",
};

describe("loadWorkerConfig", () => {
  test("reads the environment and applies defaults", () => {
    const result = loadWorkerConfig([], env);
    expect(result).toMatchObject({
      kind: "config",
      config: {
        hubUrl: "wss://hub.example/worker",
        allowedDirs: ["/srv/repos", "/tmp/scratch"],
        piBin: "pi",
        logLevel: "info",
        logFormat: "text",
      },
    });
  });

  test("a flag wins over its environment variable", () => {
    const result = loadWorkerConfig(["--name", "dev-2", "--log-level", "debug"], {
      ...env,
      PI_LOT_WORKER_NAME: "dev-1",
    });
    expect(result).toMatchObject({ kind: "config", config: { name: "dev-2", logLevel: "debug" } });
  });

  test("refuses a non-WebSocket URL and a name with spaces", () => {
    expect(loadWorkerConfig(["--hub-url", "https://hub.example"], env).kind).toBe("error");
    expect(loadWorkerConfig(["--name", "my laptop"], env).kind).toBe("error");
  });

  test("refuses an unknown flag", () => {
    expect(loadWorkerConfig(["--nope"], env).kind).toBe("error");
  });
});
