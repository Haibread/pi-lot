import {
  type ApprovalOutcome,
  applyActivity,
  type ClientActivity,
  type ClientApproval,
  type ClientBudget,
  type ClientOutput,
  type ClientPolicyChange,
  type ClientSession,
  type ClientWaiting,
  type ClientWorkstation,
  type Feedback,
  type HistoryEntry,
  type Proposal,
  type ProposalOutcome,
} from "@pi-lot/protocol";

export type Entry =
  | { kind: "user"; text: string; channel?: string | null }
  | {
      kind: "hub";
      text: string;
      channel?: string | null;
      id?: number | undefined;
      feedback?: Feedback | null | undefined;
    }
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string };

export interface ResolvedProposal {
  proposal: Proposal;
  outcome: ProposalOutcome;
}

// A terminal token a proposal created, held only until the owner says it is saved.
export interface CreatedTerminal {
  proposal: string;
  name: string;
  token: string;
}

export interface ResolvedApproval {
  approval: ClientApproval;
  outcome: ApprovalOutcome;
}

export interface ChatState {
  entries: Entry[];
  approvals: ClientApproval[];
  resolved: ResolvedApproval[];
  workstations: ClientWorkstation[];
  sessions: ClientSession[];
  // Requests the hub holds until a workstation is back.
  waitingRequests: ClientWaiting[];
  // Policy changes that loosen a workstation and wait for the owner.
  policies: ClientPolicyChange[];
  // Changes the hub's agent proposed, waiting for the owner's click.
  proposals: Proposal[];
  // What became of the proposals the page saw leave, newest first.
  resolvedProposals: ResolvedProposal[];
  createdTerminal: CreatedTerminal | null;
  budget: ClientBudget | null;
  // The followed session's activity, as the hub relays it.
  activity: ClientActivity | null;
  waiting: number;
  connected: boolean;
  chatOpen: boolean;
  unread: number;
}

export type ChatAction =
  | { type: "sent"; text: string }
  | { type: "received"; output: ClientOutput }
  | { type: "rated"; id: number; feedback: Feedback | null }
  | { type: "connection"; connected: boolean }
  | { type: "chat"; open: boolean }
  | { type: "token.saved" };

export const initialChat: ChatState = {
  entries: [],
  approvals: [],
  resolved: [],
  workstations: [],
  sessions: [],
  waitingRequests: [],
  policies: [],
  proposals: [],
  resolvedProposals: [],
  createdTerminal: null,
  budget: null,
  activity: null,
  waiting: 0,
  connected: false,
  chatOpen: false,
  unread: 0,
};

export const OUTCOME_WORDS: Record<ApprovalOutcome, string> = {
  approved: "approved",
  denied: "denied",
  cancelled: "cancelled by the session",
  interrupted: "interrupted",
  superseded: "asked again after a policy change",
};

function historyEntry(entry: HistoryEntry): Entry {
  switch (entry.kind) {
    case "user":
      return { kind: "user", text: entry.text, channel: entry.channel };
    case "reply":
      return {
        kind: "hub",
        text: entry.text,
        channel: entry.channel,
        id: entry.id,
        feedback: entry.feedback,
      };
    case "notice":
      return { kind: "notice", text: entry.text };
  }
}

function withEntry(state: ChatState, entry: Entry): ChatState {
  return {
    ...state,
    entries: [...state.entries, entry],
    unread: state.chatOpen || entry.kind === "user" ? state.unread : state.unread + 1,
  };
}

export function hubReplies(state: ChatState): string[] {
  return state.entries.flatMap((entry) => (entry.kind === "hub" ? [entry.text] : []));
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "sent":
      return {
        ...withEntry(state, { kind: "user", text: action.text }),
        waiting: state.waiting + 1,
      };
    case "token.saved":
      return { ...state, createdTerminal: null };
    case "rated":
      return {
        ...state,
        entries: state.entries.map((entry) =>
          entry.kind === "hub" && entry.id === action.id
            ? { ...entry, feedback: action.feedback }
            : entry,
        ),
      };
    case "chat":
      return { ...state, chatOpen: action.open, unread: action.open ? 0 : state.unread };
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
            ...withEntry(state, { kind: "hub", text: output.text, id: output.id }),
            waiting: Math.max(0, state.waiting - 1),
          };
        case "error":
          return {
            ...withEntry(state, { kind: "error", text: output.text }),
            waiting: Math.max(0, state.waiting - 1),
          };
        case "notice":
          return withEntry(state, { kind: "notice", text: output.text });
        case "queued":
          return state;
        case "history":
          return { ...state, entries: output.entries.map(historyEntry) };
        case "workstations":
          return { ...state, workstations: output.workstations };
        case "sessions":
          return { ...state, sessions: output.sessions };
        case "waiting":
          return { ...state, waitingRequests: output.requests };
        case "policies":
          return { ...state, policies: output.changes };
        case "proposals":
          return { ...state, proposals: output.proposals };
        case "proposal.resolved": {
          const proposal = state.proposals.find((p) => p.id === output.id);
          if (!proposal) {
            return state;
          }
          return {
            ...state,
            proposals: state.proposals.filter((p) => p.id !== output.id),
            resolvedProposals: [{ proposal, outcome: output.outcome }, ...state.resolvedProposals],
          };
        }
        case "terminal.created": {
          const { proposal, name, token } = output;
          return { ...state, createdTerminal: { proposal, name, token } };
        }
        case "budget":
          return { ...state, budget: output.budget };
        case "activity":
          return { ...state, activity: applyActivity(state.activity, output) };
        case "approval":
          return {
            ...state,
            approvals: [
              ...state.approvals.filter((a) => a.requestId !== output.approval.requestId),
              output.approval,
            ],
          };
        case "approval.resolved": {
          const approval = state.approvals.find((a) => a.requestId === output.requestId);
          if (!approval) {
            return state;
          }
          return {
            ...withEntry(state, {
              kind: "notice",
              text: `Approval ${output.requestId} ${OUTCOME_WORDS[output.outcome]}.`,
            }),
            approvals: state.approvals.filter((a) => a.requestId !== output.requestId),
            resolved: [{ approval, outcome: output.outcome }, ...state.resolved],
          };
        }
      }
    }
  }
}
