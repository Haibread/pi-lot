import type {
  ApprovalOutcome,
  ClientApproval,
  ClientOutput,
  ClientWorkstation,
} from "@pi-lot/protocol";

export type Entry =
  | { kind: "user"; text: string }
  | { kind: "hub"; text: string }
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string };

export interface ChatState {
  entries: Entry[];
  approvals: ClientApproval[];
  workstations: ClientWorkstation[];
  waiting: number;
  connected: boolean;
}

export type ChatAction =
  | { type: "sent"; text: string }
  | { type: "received"; output: ClientOutput }
  | { type: "connection"; connected: boolean };

export const initialChat: ChatState = {
  entries: [],
  approvals: [],
  workstations: [],
  waiting: 0,
  connected: false,
};

const OUTCOME_WORDS: Record<ApprovalOutcome, string> = {
  approved: "approved",
  denied: "denied",
  cancelled: "cancelled by the session",
  interrupted: "interrupted",
};

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "sent":
      return {
        ...state,
        entries: [...state.entries, { kind: "user", text: action.text }],
        waiting: state.waiting + 1,
      };
    case "connection":
      // The hub resends every pending approval when the client reconnects.
      return action.connected
        ? { ...state, connected: true }
        : { ...state, connected: false, approvals: [] };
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
        case "workstations":
          return { ...state, workstations: output.workstations };
        case "approval":
          return {
            ...state,
            approvals: [
              ...state.approvals.filter((a) => a.requestId !== output.approval.requestId),
              output.approval,
            ],
          };
        case "approval.resolved": {
          if (!state.approvals.some((a) => a.requestId === output.requestId)) {
            return state;
          }
          return {
            ...state,
            approvals: state.approvals.filter((a) => a.requestId !== output.requestId),
            entries: [
              ...state.entries,
              {
                kind: "notice",
                text: `Approval ${output.requestId} ${OUTCOME_WORDS[output.outcome]}.`,
              },
            ],
          };
        }
      }
    }
  }
}
