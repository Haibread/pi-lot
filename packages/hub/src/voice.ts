// Voice messages on the hub's side of the speech API: bounds the audio it fetches, and brings
// a reply down to the few sentences it speaks back.
import type { Attachment, OutboundFile } from "./channel.ts";
import { log } from "./log.ts";
import type { Speech } from "./speech.ts";

export const VOICE_LIMITS = {
  bytes: 5 * 1024 * 1024,
  seconds: 300,
  // About thirty seconds of speech: the full reply is the text beside it.
  spokenChars: 400,
};

// Marks the owner's words as heard rather than typed, in the prompt and in the conversation.
// It also keeps a transcript from ever reading as a command.
export const TRANSCRIBED = "(transcribed)";

const DOWNLOAD_TIMEOUT_MS = 30_000;

// The only hosts audio is fetched from, matched exactly: an attachment's URL never makes the
// hub call any other address.
export const AUDIO_HOSTS: ReadonlySet<string> = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type Heard = { ok: true; text: string } | { ok: false; error: string };

export class Voice {
  #speech: Speech;
  #fetch: Fetch;
  #limits: typeof VOICE_LIMITS;

  constructor(options: { speech: Speech; fetch?: Fetch; limits?: typeof VOICE_LIMITS }) {
    this.#speech = options.speech;
    this.#fetch = options.fetch ?? fetch;
    this.#limits = options.limits ?? VOICE_LIMITS;
  }

  async hear(attachment: Attachment): Promise<Heard> {
    const { bytes, seconds } = this.#limits;
    if ((attachment.seconds ?? 0) > seconds || (attachment.size ?? 0) > bytes) {
      return { ok: false, error: tooLong(this.#limits) };
    }
    let data: Uint8Array | null;
    try {
      data = await this.#download(attachment.url);
    } catch (error) {
      log.warning("voice.download.failed", { error });
      return { ok: false, error: "The voice message could not be fetched." };
    }
    if (data === null) {
      return { ok: false, error: tooLong(this.#limits) };
    }
    const started = performance.now();
    try {
      const text = await this.#speech.transcribe({
        name: attachment.name,
        contentType: attachment.contentType ?? "application/octet-stream",
        data,
      });
      log.info("voice.transcribed", {
        bytes: data.length,
        chars: text.length,
        ms: Math.round(performance.now() - started),
      });
      if (text === "") {
        return { ok: false, error: "No words were heard in the voice message." };
      }
      return { ok: true, text };
    } catch (error) {
      log.warning("voice.transcribe.failed", { error });
      return { ok: false, error: "The voice message could not be transcribed." };
    }
  }

  // The spoken part of a reply, or null when it has nothing to say aloud.
  async speak(reply: string): Promise<OutboundFile | null> {
    const text = spokenText(reply, this.#limits.spokenChars);
    if (text === "") {
      return null;
    }
    const started = performance.now();
    const file = await this.#speech.synthesize(text);
    log.info("voice.synthesized", {
      chars: text.length,
      bytes: file.data.length,
      ms: Math.round(performance.now() - started),
    });
    return file;
  }

  // Null once the body passes the byte limit, whatever its announced length.
  async #download(url: string): Promise<Uint8Array | null> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !AUDIO_HOSTS.has(parsed.hostname)) {
      throw new Error("the attachment is not served over https by Discord");
    }
    const response = await this.#fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok || !response.body) {
      throw new Error(`the attachment answered ${response.status}`);
    }
    const limit = this.#limits.bytes;
    if (Number(response.headers.get("content-length") ?? 0) > limit) {
      await response.body.cancel();
      return null;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > limit) {
        return null;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
}

function tooLong(limits: typeof VOICE_LIMITS): string {
  const mb = limits.bytes / (1024 * 1024);
  return `The voice message is too long: the hub reads up to ${limits.seconds / 60} minutes or ${mb} MB.`;
}

// Markdown read aloud is noise: code, addresses and markup go, and a long reply is cut at the
// last sentence that fits.
export function spokenText(markdown: string, max: number): string {
  const plain = markdown
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/[*~|]+/g, "")
    .replace(/(^|\s)_+|_+(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= max) {
    return plain;
  }
  const cut = plain.slice(0, max);
  const end = Math.max(...[". ", "! ", "? "].map((stop) => cut.lastIndexOf(stop)));
  if (end >= max / 2) {
    return cut.slice(0, end + 1);
  }
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 0 ? space : max)}…`;
}
