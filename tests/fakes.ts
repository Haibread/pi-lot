import { vi } from "vitest";
import type { ChatApi } from "../src/matrix.ts";
import type { Agent } from "../src/runner.ts";

export function fakeChat() {
  return {
    joinRoom: vi.fn<ChatApi["joinRoom"]>(async () => {}),
    sendText: vi.fn<ChatApi["sendText"]>(async () => "$event"),
    sendEvent: vi.fn<ChatApi["sendEvent"]>(async () => "$event"),
    editText: vi.fn<ChatApi["editText"]>(async () => {}),
    setTyping: vi.fn<ChatApi["setTyping"]>(async () => {}),
    downloadMedia: vi.fn<ChatApi["downloadMedia"]>(
      async () => new Uint8Array([1, 2, 3]),
    ),
    getSpaceHierarchy: vi.fn<ChatApi["getSpaceHierarchy"]>(async () => []),
    getRoomState: vi.fn<ChatApi["getRoomState"]>(async () => []),
    getJoinedRooms: vi.fn<ChatApi["getJoinedRooms"]>(async () => []),
    getEvent: vi.fn<ChatApi["getEvent"]>(async () => {
      throw new Error("no such event");
    }),
    getEventsBetween: vi.fn<ChatApi["getEventsBetween"]>(async () => []),
    createRoom: vi.fn<ChatApi["createRoom"]>(async () => "!new:localhost"),
    setRoomState: vi.fn<ChatApi["setRoomState"]>(async () => {}),
  };
}

// Echoes the prompt, unless `reply` says otherwise.
export function fakeAgent(reply?: Agent["reply"]) {
  return {
    reply: vi.fn<Agent["reply"]>(
      reply ?? (async (_room, prompt) => `echo: ${prompt.text}`),
    ),
    reset: vi.fn<Agent["reset"]>(async () => {}),
  };
}
