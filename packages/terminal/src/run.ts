import {
  applyActivity,
  type ClientActivity,
  type Delivery,
  TerminalOutput,
} from "@pi-lot/protocol";
import type { Command } from "./config.ts";
import { activityLines, printable, replyLines, sessionLines } from "./render.ts";

export const CLOSE_REVOKED = 4403;

export interface RunOptions {
  url: string;
  // Null for a hub that runs without authentication.
  token: string | null;
  command: Command;
  delivery: Delivery;
  // The lines the owner types, sent to the followed session or, in a chat, to the hub.
  input: AsyncIterable<string>;
  write: (line: string) => void;
}

// Connects to the hub and runs one command; resolves with the process's exit code.
export function run(options: RunOptions): Promise<number> {
  const { command, write } = options;
  // The token goes in a header: a URL ends up in proxy and server logs.
  const socket = new WebSocket(options.url, {
    headers: options.token === null ? {} : { Authorization: `Bearer ${options.token}` },
  });
  let opened = false;
  let leaving = false;
  let shown: ClientActivity | null = null;
  const send = (input: unknown) => socket.send(JSON.stringify(input));
  const leave = () => {
    leaving = true;
    socket.close(1000);
  };
  // Ctrl-D ends the input, and the client with it.
  const sendLines = async (toInput: (text: string) => unknown) => {
    for await (const line of options.input) {
      const text = line.trim();
      if (text !== "" && socket.readyState === WebSocket.OPEN) {
        send(toInput(text));
      }
    }
    if (socket.readyState === WebSocket.OPEN) {
      leave();
    }
  };

  return new Promise((resolve) => {
    let code = 0;
    socket.addEventListener("open", () => {
      opened = true;
      if (command.kind === "follow") {
        send({ type: "session.follow", sessionId: command.sessionId });
        write(`Following ${command.sessionId}. Each line you type is sent to it; Ctrl-D quits.`);
        void sendLines((text) => ({
          type: "session.send",
          sessionId: command.sessionId,
          text,
          delivery: options.delivery,
        }));
      } else if (command.kind === "chat") {
        write("Talking to the hub. Each line you type is sent to it; Ctrl-D quits.");
        void sendLines((text) => ({ type: "message", text }));
      }
    });
    socket.addEventListener("message", (message) => {
      let json: unknown;
      try {
        json = JSON.parse(String(message.data));
      } catch {
        return;
      }
      const parsed = TerminalOutput.safeParse(json);
      if (!parsed.success) {
        return;
      }
      const output = parsed.data;
      if (output.type === "notice" || output.type === "error") {
        write(`${output.type}: ${printable(output.text)}`);
      } else if (output.type === "reply") {
        for (const line of replyLines(output.text)) {
          write(line);
        }
      } else if (output.type === "queued") {
        write(`queued: position ${output.position}`);
      } else if (command.kind === "chat") {
        return;
      } else if (output.type === "sessions") {
        if (command.kind === "list") {
          for (const line of sessionLines(output.sessions)) {
            write(line);
          }
          leave();
        } else if (
          shown === null &&
          !output.sessions.some((session) => session.sessionId === command.sessionId)
        ) {
          write(`error: the hub knows no session ${printable(command.sessionId)}.`);
          code = 1;
          leave();
        }
      } else if (command.kind === "follow" && output.activity.sessionId === command.sessionId) {
        const next = applyActivity(shown, output);
        for (const line of activityLines(shown, next, output)) {
          write(line);
        }
        shown = next;
      }
    });
    socket.addEventListener("close", (event) => {
      if (leaving) {
        resolve(code);
        return;
      }
      if (!opened) {
        write("error: the hub refused the connection: check the public URL and the token.");
      } else if (event.code === CLOSE_REVOKED) {
        write("error: this terminal's token was revoked.");
      } else {
        write("error: the hub closed the connection.");
      }
      resolve(1);
    });
  });
}
