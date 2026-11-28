import { describe, expect, test } from "bun:test";
import { loadHubConfig } from "../src/config.ts";

const env = {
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

  test("reads hub.yaml from the XDG config directory unless a file is given", () => {
    expect(loadHubConfig([], { ...env, XDG_CONFIG_HOME: "/etc/xdg" })).toMatchObject({
      config: { configFile: "/etc/xdg/pi-lot/hub.yaml" },
    });
    expect(
      loadHubConfig(["--config-file", "/srv/hub.yaml"], { ...env, PI_LOT_CONFIG_FILE: "/x.yaml" }),
    ).toMatchObject({ config: { configFile: "/srv/hub.yaml" } });
  });
});

describe("loadHubConfig, memory", () => {
  test("keeps the memory in the config file's directory unless a directory is given", () => {
    expect(loadHubConfig(["--config-file", "/srv/pi-lot/hub.yaml"], env)).toMatchObject({
      config: { memoryDir: "/srv/pi-lot" },
    });
    expect(
      loadHubConfig(["--memory-dir", "/srv/memory"], { ...env, PI_LOT_MEMORY_DIR: "/x" }),
    ).toMatchObject({ config: { memoryDir: "/srv/memory" } });
    expect(loadHubConfig([], { ...env, PI_LOT_MEMORY_DIR: "/var/lib/memory" })).toMatchObject({
      config: { memoryDir: "/var/lib/memory" },
    });
  });
});

describe("loadHubConfig, Discord", () => {
  const token = "fake-discord-token-value";
  const owner = "100000000000000001";

  test("is off unless both the token and the owner are set", () => {
    expect(loadHubConfig([], env)).toMatchObject({ kind: "config", config: { discord: null } });
    expect(
      loadHubConfig(["--discord-owner-id", owner], { ...env, PI_LOT_DISCORD_TOKEN: token }),
    ).toMatchObject({ kind: "config", config: { discord: { token, ownerId: owner } } });
  });

  test("refuses one without the other, and never prints the token", () => {
    const result = loadHubConfig([], { ...env, PI_LOT_DISCORD_TOKEN: token });
    expect(result.kind).toBe("error");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(loadHubConfig(["--discord-owner-id", owner], env).kind).toBe("error");
  });

  test("answers in direct messages only, unless server channels are listed", () => {
    const discordEnv = { ...env, PI_LOT_DISCORD_TOKEN: token, PI_LOT_DISCORD_OWNER_ID: owner };
    expect(loadHubConfig([], discordEnv)).toMatchObject({
      config: { discord: { channelIds: [] } },
    });
    const channels = "200000000000000001, 200000000000000002";
    expect(
      loadHubConfig([], { ...discordEnv, PI_LOT_DISCORD_CHANNEL_IDS: channels }),
    ).toMatchObject({
      config: { discord: { channelIds: ["200000000000000001", "200000000000000002"] } },
    });
    expect(loadHubConfig(["--discord-channel-ids", "general"], discordEnv).kind).toBe("error");
    expect(
      loadHubConfig([], { ...env, PI_LOT_DISCORD_CHANNEL_IDS: "200000000000000001" }).kind,
    ).toBe("error");
  });

  test("refuses an owner that is not a Discord user id", () => {
    const result = loadHubConfig([], {
      ...env,
      PI_LOT_DISCORD_TOKEN: token,
      PI_LOT_DISCORD_OWNER_ID: "me",
    });
    expect(result.kind).toBe("error");
    expect(JSON.stringify(result)).not.toContain(token);
  });
});

describe("loadHubConfig, voice", () => {
  const key = "mistral-key-that-must-never-print";

  test("is off without the Mistral key, and on with it, models and voice defaulted", () => {
    expect(loadHubConfig([], env)).toMatchObject({ config: { voice: null } });
    expect(loadHubConfig([], { ...env, PI_LOT_MISTRAL_API_KEY: key })).toMatchObject({
      config: {
        voice: {
          apiKey: key,
          transcriptionModel: "voxtral-mini-latest",
          speechModel: "voxtral-mini-tts-3-0",
          voice: "fr_marie_neutral",
        },
      },
    });
  });

  test("takes the models and the voice from flags or the environment", () => {
    const voiceEnv = {
      ...env,
      PI_LOT_MISTRAL_API_KEY: key,
      PI_LOT_SPEECH_VOICE: "en_paul_neutral",
      PI_LOT_TRANSCRIPTION_MODEL: "voxtral-small-latest",
    };
    expect(loadHubConfig(["--speech-model", "voxtral-tts-x"], voiceEnv)).toMatchObject({
      config: {
        voice: {
          transcriptionModel: "voxtral-small-latest",
          speechModel: "voxtral-tts-x",
          voice: "en_paul_neutral",
        },
      },
    });
  });

  test("never prints the key in an error", () => {
    const result = loadHubConfig(["--speech-voice", ""], { ...env, PI_LOT_MISTRAL_API_KEY: key });
    expect(result.kind).toBe("error");
    expect(JSON.stringify(result)).not.toContain(key);
  });
});
