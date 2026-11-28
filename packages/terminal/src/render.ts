import type {
  ClientActivity,
  ClientSession,
  ClientTurn,
  Proposal,
  StreamEvent,
} from "@pi-lot/protocol";

// Session output is untrusted: a control character could move the cursor, rewrite earlier lines
// or set the terminal's title, so every one but the newline shows as its code instead.
export function printable(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters it neutralises
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (c) =>
    c === "\t" ? "  " : `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

// Lines of session output, marked so they cannot pass for the terminal's own.
function quoted(text: string): string[] {
  return printable(text)
    .split("\n")
    .map((line) => `  │ ${line}`);
}

const TOOL_MARK = { running: "…", ok: "✓", error: "✗" } as const;

export function eventLines(event: StreamEvent): string[] {
  if (event.kind === "text") {
    return ["session:", ...quoted(event.text)];
  }
  const head = `${TOOL_MARK[event.status]} ${printable(event.tool)} ${printable(event.input)}`;
  return event.status === "running" || event.output === ""
    ? [head]
    : [head, ...quoted(event.output)];
}

const time = (iso: string) => iso.slice(11, 19);

export function turnLine(turn: ClientTurn): string {
  const from = turn.from === "terminal" ? ", from the terminal" : "";
  return turn.endedAt === null
    ? `── turn started ${time(turn.startedAt)}${from}`
    : `── turn ended ${time(turn.endedAt)}${from}`;
}

export function sessionLines(sessions: ClientSession[]): string[] {
  if (sessions.length === 0) {
    return ["No session."];
  }
  return sessions.map((session) =>
    [
      session.sessionId,
      session.status,
      session.workstation,
      printable(session.cwd),
      ...(session.label ? [printable(session.label)] : []),
      ...(session.turn?.from === "terminal" ? ["(from the terminal)"] : []),
    ].join("  "),
  );
}

// What changed between what the terminal showed and the hub's update, as lines to print.
export function activityLines(
  shown: ClientActivity | null,
  next: ClientActivity,
  update: { reset: boolean; activity: ClientActivity },
): string[] {
  const lines: string[] = [];
  if (update.reset && next.earlier > 0) {
    lines.push(`(${next.earlier} earlier events not shown)`);
  }
  const events = update.reset ? next.events : update.activity.events;
  const sameTurn =
    shown?.turn?.startedAt === next.turn?.startedAt &&
    shown?.turn?.endedAt === next.turn?.endedAt &&
    shown?.turn?.from === next.turn?.from;
  if (next.turn && next.turn.endedAt === null && (update.reset || !sameTurn)) {
    lines.push(turnLine(next.turn));
  }
  for (const event of events) {
    lines.push(...eventLines(event));
  }
  if (next.turn && next.turn.endedAt !== null && (update.reset || !sameTurn)) {
    lines.push(turnLine(next.turn));
  }
  return lines;
}

// A proposal as the hub's code wrote it, its diff indented; one that takes a passkey points to
// the web page that confirms it.
export function proposalLines(proposal: Proposal, publicUrl: string | undefined): string[] {
  const where = proposal.file === null ? "" : ` (${proposal.file})`;
  const lines = [
    `${proposal.id}  ${printable(proposal.summary)}${where}`,
    ...printable(proposal.diff)
      .split("\n")
      .map((line) => `    ${line}`),
  ];
  if (proposal.class === "passkey") {
    const url = publicUrl === undefined ? "" : `: ${publicUrl}/#proposal/${proposal.id}`;
    lines.push(
      ...proposal.widens.map((line) => `  widens: ${printable(line)}`),
      `  confirm it with your passkey in the web interface${url}`,
    );
  }
  return lines;
}
