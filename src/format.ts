import { Marked } from "marked";

const markdown = new Marked({ gfm: true, breaks: true, async: false });

// Synapse rejects events over 64 KiB, and each chunk is sent twice: as
// Markdown and as its HTML rendering. This leaves room for multi-byte text.
export const MAX_MESSAGE_CHARS = 8_000;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function renderMarkdown(text: string): string {
  return (markdown.parse(text) as string).trim();
}

function cutAtLines(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const newline = rest.lastIndexOf("\n", limit);
    const cut = newline > 0 ? newline : limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length > 0) {
    chunks.push(rest);
  }
  return chunks;
}

// Each chunk is rendered on its own, so a code block cut in two is closed at
// the end of one chunk and reopened, with its language, at the start of the next.
export function splitMessage(
  text: string,
  limit = MAX_MESSAGE_CHARS,
): string[] {
  const result: string[] = [];
  let open: Fence | undefined;
  for (const chunk of cutAtLines(text, limit)) {
    const startOpen = open;
    const lines = chunk.split("\n");
    let openedOnLastLine = false;
    lines.forEach((line, index) => {
      const fence = FENCE.exec(line);
      if (!fence) {
        return;
      }
      if (!open) {
        open = { marker: fence[1], info: fence[2] };
        openedOnLastLine = index === lines.length - 1;
      } else if (closes(fence, open)) {
        open = undefined;
      }
    });
    // A fence opened on the last line moves to the next chunk, which reopens
    // it anyway; a chunk holding only the closing fence is dropped, since the
    // previous chunk already closed the block.
    const body = openedOnLastLine ? lines.slice(0, -1) : lines;
    if (
      body.join("").trim() === "" ||
      (startOpen && !open && isOnlyFence(body))
    ) {
      continue;
    }
    let out = body.join("\n");
    if (startOpen) {
      out = `${startOpen.marker}${startOpen.info}\n${out}`;
    }
    if (open && !openedOnLastLine) {
      out = `${out}\n${open.marker}`;
    }
    result.push(out);
  }
  return result;
}

interface Fence {
  marker: string;
  info: string;
}

function closes(fence: RegExpExecArray, open: Fence): boolean {
  return (
    fence[1][0] === open.marker[0] &&
    fence[1].length >= open.marker.length &&
    fence[2].trim() === ""
  );
}

function isOnlyFence(lines: string[]): boolean {
  return lines.length === 1 && FENCE.test(lines[0]);
}
