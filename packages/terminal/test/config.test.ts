import { describe, expect, test } from "bun:test";
import { loadTerminalConfig, terminalUrl } from "../src/config.ts";

describe("terminal config", () => {
  test("reads the command, the hub's URL and the token file, flags first", () => {
    const result = loadTerminalConfig(["follow", "s-1", "--follow-up"], {
      PI_LOT_PUBLIC_URL: "https://pilot.example.com",
      XDG_CONFIG_HOME: "/home/me/.config",
    });
    expect(result).toEqual({
      kind: "config",
      command: { kind: "follow", sessionId: "s-1" },
      config: {
        publicUrl: "https://pilot.example.com",
        tokenFile: "/home/me/.config/pi-lot/terminal-token",
        noToken: false,
        delivery: "followUp",
      },
    });
    const flagged = loadTerminalConfig(
      ["list", "--public-url", "http://localhost:8484", "--token-file", "/tmp/t"],
      { PI_LOT_PUBLIC_URL: "https://other.example", PI_LOT_TERMINAL_TOKEN_FILE: "/tmp/u" },
    );
    expect(flagged).toMatchObject({
      command: { kind: "list" },
      config: { publicUrl: "http://localhost:8484", tokenFile: "/tmp/t", delivery: "steer" },
    });
    expect(loadTerminalConfig(["chat"], { PI_LOT_PUBLIC_URL: "https://a.example" })).toMatchObject({
      command: { kind: "chat" },
    });
    expect(
      loadTerminalConfig(["chat", "s-1"], { PI_LOT_PUBLIC_URL: "https://a.example" }).kind,
    ).toBe("error");
  });

  test("connects with no token to a hub on this machine only", () => {
    expect(
      loadTerminalConfig(["chat", "--no-token", "--public-url", "http://localhost:8485"], {}),
    ).toMatchObject({ kind: "config", config: { noToken: true } });
    expect(
      loadTerminalConfig(["chat"], {
        PI_LOT_PUBLIC_URL: "http://127.0.0.1:8485",
        PI_LOT_TERMINAL_NO_TOKEN: "1",
      }),
    ).toMatchObject({ kind: "config", config: { noToken: true } });
    expect(
      loadTerminalConfig(["chat", "--no-token"], { PI_LOT_PUBLIC_URL: "https://a.example" }).kind,
    ).toBe("error");
    expect(loadTerminalConfig(["chat"], { PI_LOT_PUBLIC_URL: "https://a.example" })).toMatchObject({
      kind: "config",
      config: { noToken: false },
    });
  });

  test("refuses a missing command, a missing URL and a token flag", () => {
    expect(loadTerminalConfig([], { PI_LOT_PUBLIC_URL: "https://a.example" }).kind).toBe("error");
    expect(loadTerminalConfig(["follow"], { PI_LOT_PUBLIC_URL: "https://a.example" }).kind).toBe(
      "error",
    );
    expect(loadTerminalConfig(["list"], {}).kind).toBe("error");
    expect(loadTerminalConfig(["list", "--token", "x"], {}).kind).toBe("error");
  });

  test("sends a token over plain http to this machine only", () => {
    const at = (url: string) => loadTerminalConfig(["list"], { PI_LOT_PUBLIC_URL: url }).kind;
    expect(at("http://pilot.example.com")).toBe("error");
    expect(at("http://192.168.1.10:8484")).toBe("error");
    expect(at("http://localhost.example.com")).toBe("error");
    expect(at("http://localhost:8484")).toBe("config");
    expect(at("http://127.0.0.1:8484")).toBe("config");
    expect(at("http://[::1]:8484")).toBe("config");
    expect(at("https://pilot.example.com")).toBe("config");
  });

  test("reaches the terminal endpoint on the web interface's origin", () => {
    expect(terminalUrl("https://pilot.example.com")).toBe("wss://pilot.example.com/terminal");
    expect(terminalUrl("http://localhost:8484/")).toBe("ws://localhost:8484/terminal");
  });
});
