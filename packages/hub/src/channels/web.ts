import type { ClientOutput } from "@pi-lot/protocol";
import { type Capabilities, type Conversation, fitReply, type Output } from "../channel.ts";

// The web page draws approvals in a sheet of its own; replies are plain text.
export const WEB_CAPABILITIES: Capabilities = {
  buttons: false,
  files: false,
  markdown: false,
  maxLength: Number.POSITIVE_INFINITY,
  live: true,
};

export function toClientOutput(output: Output): ClientOutput {
  return output.type === "reply"
    ? { type: "reply", text: fitReply(output, WEB_CAPABILITIES).text }
    : output;
}

export function webConversation(id: string, send: (output: ClientOutput) => void): Conversation {
  return {
    id: `web:${id}`,
    channel: "web",
    capabilities: WEB_CAPABILITIES,
    send: (output) => send(toClientOutput(output)),
  };
}
