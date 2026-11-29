import type { TerminalOutput } from "@pi-lot/protocol";
import { type Capabilities, type Conversation, fitReply, type Output } from "../channel.ts";

// A terminal follows sessions as a browser does, so it is live.
export const TERMINAL_CAPABILITIES: Capabilities = {
  buttons: false,
  files: false,
  markdown: false,
  maxLength: Number.POSITIVE_INFINITY,
  live: true,
};

// What a terminal is shown of the hub's output: a reply as plain text, without choices or files.
export function toTerminalOutput(output: Output): TerminalOutput | null {
  switch (output.type) {
    case "reply":
      return { type: "reply", text: fitReply(output, TERMINAL_CAPABILITIES).text };
    case "queued":
    case "notice":
    case "error":
    case "sessions":
    case "activity":
      return output;
    default:
      return null;
  }
}

export function terminalConversation(
  id: string,
  send: (output: TerminalOutput) => void,
): Conversation {
  return {
    id: `terminal:${id}`,
    channel: "terminal",
    capabilities: TERMINAL_CAPABILITIES,
    turnMark: "terminal",
    send: (output) => {
      const shown = toTerminalOutput(output);
      if (shown !== null) {
        send(shown);
      }
    },
  };
}
