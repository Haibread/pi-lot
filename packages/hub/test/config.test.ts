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

  const devEnv = { ...env, PI_LOT_STATE_DIR: "/srv/pi-lot-dev" };

  test("authenticates unless --dev-no-auth or PI_LOT_DEV_NO_AUTH says otherwise", () => {
    expect(loadHubConfig([], devEnv)).toMatchObject({
      kind: "config",
      config: { devNoAuth: false },
    });
    expect(loadHubConfig(["--dev-no-auth"], devEnv)).toMatchObject({
      kind: "config",
      config: { devNoAuth: true },
    });
    expect(loadHubConfig([], { ...devEnv, PI_LOT_DEV_NO_AUTH: "true" })).toMatchObject({
      kind: "config",
      config: { devNoAuth: true },
    });
    expect(loadHubConfig([], { ...devEnv, PI_LOT_DEV_NO_AUTH: "maybe" }).kind).toBe("error");
  });

  test("--dev-no-auth refuses the default state directory, where the real hub keeps its passkeys", () => {
    expect(loadHubConfig([], { ...env, PI_LOT_DEV_NO_AUTH: "true" }).kind).toBe("error");
    const xdg = { ...env, XDG_STATE_HOME: "/home/me/.local/state" };
    expect(
      loadHubConfig(["--dev-no-auth", "--state-dir", "/home/me/.local/state/pi-lot/"], xdg).kind,
    ).toBe("error");
    expect(loadHubConfig(["--dev-no-auth", "--state-dir", "/home/me/dev-hub"], xdg)).toMatchObject({
      kind: "config",
      config: { devNoAuth: true, stateDir: "/home/me/dev-hub" },
    });
  });

  test("--dev-no-auth refuses to listen anywhere but on a loopback address", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "hub.example.org", "localhost"]) {
      expect(loadHubConfig(["--dev-no-auth", "--host", host], devEnv).kind).toBe("error");
    }
    expect(loadHubConfig(["--dev-no-auth"], { ...devEnv, PI_LOT_HOST: "0.0.0.0" }).kind).toBe(
      "error",
    );
    expect(
      loadHubConfig([], { ...devEnv, PI_LOT_DEV_NO_AUTH: "true", PI_LOT_HOST: "0.0.0.0" }).kind,
    ).toBe("error");
    for (const host of ["127.0.0.1", "::1"]) {
      expect(loadHubConfig(["--dev-no-auth", "--host", host], devEnv)).toMatchObject({
        kind: "config",
        config: { host, devNoAuth: true },
      });
    }
  });

  test("--dev-no-auth takes a public URL on http://localhost or http://127.0.0.1 only", () => {
    for (const url of [
      "https://localhost:8485",
      "http://hub.example.org",
      "http://[::1]:8485",
      "http://192.168.1.10:8485",
      "http://localhost.attacker.com:8485",
      "http://127.0.0.1.nip.io:8485",
      "http://localhost@attacker.com:8485",
    ]) {
      expect(loadHubConfig(["--dev-no-auth", "--public-url", url], devEnv).kind).toBe("error");
    }
    for (const url of ["http://localhost:8485", "http://127.0.0.1:8485"]) {
      expect(loadHubConfig(["--dev-no-auth", "--public-url", url], devEnv)).toMatchObject({
        kind: "config",
        config: { publicUrl: url },
      });
    }
  });

  test("takes no configuration file nor memory directory", () => {
    for (const flag of ["--config-file", "--memory-dir"]) {
      expect(loadHubConfig([flag, "/srv/pi-lot"], env)).toMatchObject({ kind: "error" });
    }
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

describe("loadHubConfig, provider extensions", () => {
  test("loads none by default and leaves Claude Code's configuration alone", () => {
    expect(loadHubConfig([], env)).toMatchObject({
      kind: "config",
      config: { providerExtensions: [], claudeConfigDir: null },
    });
  });

  test("takes repeated flags, or a comma-separated variable, as absolute paths", () => {
    expect(
      loadHubConfig(["--provider-extension", "/opt/a", "--provider-extension", "b"], {
        ...env,
        PI_LOT_PROVIDER_EXTENSIONS: "/opt/ignored",
      }),
    ).toMatchObject({
      kind: "config",
      config: { providerExtensions: ["/opt/a", `${process.cwd()}/b`] },
    });
    expect(
      loadHubConfig([], { ...env, PI_LOT_PROVIDER_EXTENSIONS: "/opt/a, /opt/b," }),
    ).toMatchObject({ kind: "config", config: { providerExtensions: ["/opt/a", "/opt/b"] } });
  });

  test("gives Claude Code a configuration directory of its own in the state directory, whatever CLAUDE_CONFIG_DIR says", () => {
    const argv = ["--provider-extension", "/opt/a", "--state-dir", "/srv/pi-lot"];
    for (const claudeConfigDir of [undefined, "/home/owner/.claude"]) {
      expect(loadHubConfig(argv, { ...env, CLAUDE_CONFIG_DIR: claudeConfigDir })).toMatchObject({
        kind: "config",
        config: { claudeConfigDir: "/srv/pi-lot/claude-code" },
      });
    }
  });
});
