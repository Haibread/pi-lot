import type { ClientOutput } from "@pi-lot/protocol";

export type Entry =
  | { kind: "user"; text: string }
  | { kind: "hub"; text: string }
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string };

export interface ChatState {
  entries: Entry[];
  waiting: number;
  connected: boolean;
}

export type ChatAction =
  | { type: "sent"; text: string }
  | { type: "received"; output: ClientOutput }
  | { type: "connection"; connected: boolean };

export const initialChat: ChatState = { entries: [], waiting: 0, connected: false };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "sent":
      return {
        ...state,
        entries: [...state.entries, { kind: "user", text: action.text }],
        waiting: state.waiting + 1,
      };
    case "connection":
      return { ...state, connected: action.connected };
    case "received": {
      const { output } = action;
      switch (output.type) {
        case "reply":
          return {
            ...state,
            entries: [...state.entries, { kind: "hub", text: output.text }],
            waiting: Math.max(0, state.waiting - 1),
          };
        case "error":
          return {
            ...state,
            entries: [...state.entries, { kind: "error", text: output.text }],
            waiting: Math.max(0, state.waiting - 1),
          };
        case "notice":
          return { ...state, entries: [...state.entries, { kind: "notice", text: output.text }] };
        case "queued":
          return state;
      }
    }
  }
}
