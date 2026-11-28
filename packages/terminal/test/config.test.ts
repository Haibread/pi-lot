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
  });

  test("reads the proposal commands", () => {
    const env = { PI_LOT_PUBLIC_URL: "https://a.example" };
    expect(loadTerminalConfig(["proposals"], env)).toMatchObject({
      command: { kind: "proposals" },
    });
    expect(loadTerminalConfig(["apply", "0a1b2c"], env)).toMatchObject({
      command: { kind: "apply", id: "0a1b2c" },
    });
    expect(loadTerminalConfig(["apply"], env).kind).toBe("error");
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
