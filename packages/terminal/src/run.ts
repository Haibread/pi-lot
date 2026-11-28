import {
  applyActivity,
  type ClientActivity,
  type Delivery,
  TerminalOutput,
} from "@pi-lot/protocol";
import type { Command } from "./config.ts";
import { activityLines, printable, proposalLines, sessionLines } from "./render.ts";

export const CLOSE_REVOKED = 4403;

export interface RunOptions {
  url: string;
  token: string;
  command: Command;
  delivery: Delivery;
  // The web interface's address, which a proposal that takes a passkey points to.
  publicUrl?: string;
  // The lines the owner types: sent to the followed session, or the answer to `apply`.
  input: AsyncIterable<string>;
  write: (line: string) => void;
}

// Connects to the hub and runs one command; resolves with the process's exit code.
export function run(options: RunOptions): Promise<number> {
  const { command, write } = options;
  // The token goes in a header: a URL ends up in proxy and server logs.
  const socket = new WebSocket(options.url, {
    headers: { Authorization: `Bearer ${options.token}` },
  });
  let opened = false;
  let leaving = false;
  let shown: ClientActivity | null = null;
  // `apply` asks once, on the first list of proposals, then waits for the one it sent to go.
  let asked = false;
  let applying = false;
  const send = (input: unknown) => socket.send(JSON.stringify(input));
  const leave = () => {
    leaving = true;
    socket.close(1000);
  };

  return new Promise((resolve) => {
    let code = 0;
    socket.addEventListener("open", () => {
      opened = true;
      if (command.kind === "follow") {
        send({ type: "session.follow", sessionId: command.sessionId });
        write(`Following ${command.sessionId}. Each line you type is sent to it; Ctrl-D quits.`);
        void (async () => {
          for await (const line of options.input) {
            const text = line.trim();
            if (text !== "" && socket.readyState === WebSocket.OPEN) {
              send({
                type: "session.send",
                sessionId: command.sessionId,
                text,
                delivery: options.delivery,
              });
            }
          }
          if (socket.readyState === WebSocket.OPEN) {
            leave();
          }
        })();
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
        if (output.type === "error" && applying) {
          code = 1;
          leave();
        }
      } else if (output.type === "proposals") {
        if (command.kind === "proposals") {
          if (output.proposals.length === 0) {
            write("No proposal.");
          }
          for (const proposal of output.proposals) {
            write("");
            for (const line of proposalLines(proposal, options.publicUrl)) {
              write(line);
            }
          }
          leave();
        } else if (command.kind === "apply" && !asked) {
          asked = true;
          const proposal = output.proposals.find((p) => p.id === command.id);
          if (!proposal) {
            write(`error: no proposal ${printable(command.id)} is pending.`);
            code = 1;
            leave();
            return;
          }
          for (const line of proposalLines(proposal, options.publicUrl)) {
            write(line);
          }
          if (proposal.class === "passkey") {
            code = 1;
            leave();
            return;
          }
          write("Type yes to apply exactly this change:");
          void (async () => {
            for await (const line of options.input) {
              if (line.trim() === "yes" && socket.readyState === WebSocket.OPEN) {
                applying = true;
                send({ type: "proposal.apply", id: proposal.id, hash: proposal.hash });
              } else {
                write("Not applied.");
                leave();
              }
              return;
            }
            leave();
          })();
        } else if (command.kind === "apply" && applying) {
          if (!output.proposals.some((p) => p.id === command.id)) {
            leave();
          }
        }
      } else if (output.type === "sessions") {
        if (command.kind === "list") {
          for (const line of sessionLines(output.sessions)) {
            write(line);
          }
          leave();
        } else if (
          command.kind === "follow" &&
          shown === null &&
          !output.sessions.some((session) => session.sessionId === command.sessionId)
        ) {
          write(`error: the hub knows no session ${printable(command.sessionId)}.`);
          code = 1;
          leave();
        }
      } else if (
        output.type === "activity" &&
        command.kind === "follow" &&
        output.activity.sessionId === command.sessionId
      ) {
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
