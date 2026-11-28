// The contract between the hub and the channels the owner talks to it from. An adapter
// translates both ways and holds no logic of its own: the hub never knows which channel
// it is talking to beyond the capabilities the conversation declares.
import type {
  ApprovalAnswer,
  ApprovalOutcome,
  ClientActivity,
  ClientApproval,
  ClientBudget,
  ClientPolicyChange,
  ClientSession,
  ClientWaiting,
  Delivery,
  HistoryEntry,
  Proposal,
  ProposalAnswer,
  ProposalOutcome,
  TurnFrom,
} from "@pi-lot/protocol";

export interface Capabilities {
  buttons: boolean;
  files: boolean;
  markdown: boolean;
  maxLength: number;
  // A live conversation shows the hub's state as it changes: it receives the session list
  // and every pending approval, wherever the owner last wrote from.
  live: boolean;
}

export interface Attachment {
  kind: "voice" | "image" | "file";
  name: string;
  contentType: string | null;
  url: string;
  // What the channel announces, when it does: the hub refuses a voice message over its limits
  // before fetching it.
  size?: number | null;
  seconds?: number | null;
}

export interface Inbound {
  channel: string;
  user: string;
  text: string;
  attachments: Attachment[];
}

export interface Choice {
  label: string;
}

export interface OutboundFile {
  name: string;
  contentType: string;
  data: Uint8Array;
}

export interface Reply {
  type: "reply";
  text: string;
  // The stored reply, for a verdict on it.
  id?: number;
  choices?: Choice[];
  files?: OutboundFile[];
}

export type Output =
  | Reply
  | { type: "notice"; text: string }
  | { type: "queued"; position: number }
  | { type: "error"; text: string }
  | { type: "approval"; approval: ClientApproval }
  | { type: "approval.resolved"; requestId: string; outcome: ApprovalOutcome }
  | { type: "sessions"; sessions: ClientSession[] }
  | { type: "budget"; budget: ClientBudget }
  | { type: "history"; entries: HistoryEntry[] }
  | { type: "waiting"; requests: ClientWaiting[] }
  | { type: "policies"; changes: ClientPolicyChange[] }
  | { type: "proposals"; proposals: Proposal[] }
  | { type: "proposal.resolved"; id: string; outcome: ProposalOutcome }
  | { type: "activity"; reset: boolean; activity: ClientActivity };

// A session just started on behalf of a conversation, as an adapter that can give it a
// place of its own needs to know it.
export interface StartedSession {
  sessionId: string;
  label: string | undefined;
  cwd: string;
  worker: string;
}

export interface Conversation {
  id: string;
  channel: string;
  capabilities: Capabilities;
  send: (output: Output) => void;
  // The mark a session's turn gets when this conversation's message starts or steers it: a
  // limited channel's messages are told apart from the owner's own.
  turnMark?: TurnFrom;
  // Gives a session started from this conversation a place of its own: the conversation
  // that receives its notices and results, and whose messages go to the session. Null
  // when the channel has no such place for it.
  openSession?: (session: StartedSession) => Conversation | null;
}

// What an adapter may ask of the hub. An adapter passes on the owner's messages only.
export interface ChannelHub {
  connect: (conversation: Conversation) => void;
  disconnect: (id: string) => void;
  receive: (conversation: Conversation, message: Inbound) => void;
  // The owner's message to one session, passed on by code: no LLM chooses the target.
  sendToSession: (
    conversation: Conversation,
    sessionId: string,
    text: string,
    delivery?: Delivery,
  ) => void;
  // Gives a session that already runs its place back, after a restart. False when the hub
  // knows no such session, or it has ended: its place is no longer needed.
  resumeSession: (sessionId: string, place: Conversation) => boolean;
  answerApproval: (conversation: Conversation, answer: ApprovalAnswer) => void;
  // The owner's click on a proposed change, by the hash they were shown.
  applyProposal: (conversation: Conversation, answer: ProposalAnswer) => void;
  // For a live conversation: the session whose activity it shows, or null for none.
  follow: (conversation: Conversation, sessionId: string | null) => void;
}

const CUT = "\n… (cut)";
const CUT_ATTACHED = "\n… (cut: the full text is attached)";

// Brings a reply down to what the conversation can show: choices become a numbered list
// without buttons, files become their names without file support, and a text over the
// length limit is cut, with the full text attached when files are supported.
export function fitReply(reply: Reply, capabilities: Capabilities): Reply {
  let text = reply.text;
  let choices = reply.choices ?? [];
  let files = reply.files ?? [];
  if (choices.length > 0 && !capabilities.buttons) {
    text += `\n\n${choices.map((choice, index) => `${index + 1}. ${choice.label}`).join("\n")}`;
    choices = [];
  }
  if (files.length > 0 && !capabilities.files) {
    text += `\n\nNot shown on this channel: ${files.map((file) => file.name).join(", ")}`;
    files = [];
  }
  if (text.length > capabilities.maxLength) {
    const full = text;
    const marker = capabilities.files ? CUT_ATTACHED : CUT;
    text = `${full.slice(0, Math.max(0, capabilities.maxLength - marker.length))}${marker}`;
    if (capabilities.files) {
      files = [
        ...files,
        { name: "reply.md", contentType: "text/markdown", data: new TextEncoder().encode(full) },
      ];
    }
  }
  return {
    type: "reply",
    text,
    ...(reply.id === undefined ? {} : { id: reply.id }),
    ...(choices.length > 0 ? { choices } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}

export interface ApprovalChoice {
  label: string;
  decision: ApprovalAnswer["decision"];
  scope: ApprovalAnswer["scope"];
}

// The answers an approval offers, as the web interface shows them: deny first, then the
// scopes its rule allows.
export function approvalChoices(approval: ClientApproval): ApprovalChoice[] {
  const labels: Record<ApprovalAnswer["scope"], string> = {
    once: `Run once on ${approval.workstation}`,
    session: "Allow for this session",
    always: `Always allow on ${approval.workstation}`,
  };
  return [
    { label: "Deny", decision: "deny", scope: "once" },
    ...approval.scopes.map((scope) => ({
      label: labels[scope],
      decision: "approve" as const,
      scope,
    })),
  ];
}
