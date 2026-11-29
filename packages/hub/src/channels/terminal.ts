import type { TerminalOutput } from "@pi-lot/protocol";
import type { Capabilities, Conversation, Output } from "../channel.ts";

// A terminal follows sessions as a browser does, so it is live.
export const TERMINAL_CAPABILITIES: Capabilities = {
  buttons: false,
  files: false,
  markdown: false,
  maxLength: Number.POSITIVE_INFINITY,
  live: true,
};

// What a terminal is shown of the hub's output; the conversation, the budget and the waiting
// requests are the web interface's.
export function toTerminalOutput(output: Output): TerminalOutput | null {
  switch (output.type) {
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
