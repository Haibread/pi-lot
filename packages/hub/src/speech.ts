// The hosted speech API the hub transcribes voice messages and speaks its replies with. The
// hub only knows the `Speech` interface; `MistralSpeech` is the one provider it ships.
import type { OutboundFile } from "./channel.ts";

export interface AudioClip {
  name: string;
  contentType: string;
  data: Uint8Array;
}

export interface Speech {
  transcribe: (clip: AudioClip) => Promise<string>;
  synthesize: (text: string) => Promise<OutboundFile>;
}

export const MISTRAL_DEFAULTS = {
  transcriptionModel: "voxtral-mini-latest",
  speechModel: "voxtral-mini-tts-3-0",
  voice: "fr_marie_neutral",
};

const MISTRAL_API = "https://api.mistral.ai/v1";
const TIMEOUT_MS = 60_000;

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class MistralSpeech implements Speech {
  #apiKey: string;
  #transcriptionModel: string;
  #speechModel: string;
  #voice: string;
  #fetch: Fetch;

  constructor(options: {
    apiKey: string;
    transcriptionModel: string;
    speechModel: string;
    voice: string;
    fetch?: Fetch;
  }) {
    this.#apiKey = options.apiKey;
    this.#transcriptionModel = options.transcriptionModel;
    this.#speechModel = options.speechModel;
    this.#voice = options.voice;
    this.#fetch = options.fetch ?? fetch;
  }

  async transcribe(clip: AudioClip): Promise<string> {
    const form = new FormData();
    form.set("model", this.#transcriptionModel);
    form.set("file", new Blob([clip.data], { type: clip.contentType }), clip.name);
    const body = await this.#call("audio/transcriptions", { body: form });
    const text = (body as { text?: unknown }).text;
    if (typeof text !== "string") {
      throw new Error("the transcription has no text");
    }
    return text.trim();
  }

  async synthesize(text: string): Promise<OutboundFile> {
    const body = await this.#call("audio/speech", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.#speechModel,
        input: text,
        voice_id: this.#voice,
        response_format: "mp3",
      }),
    });
    const audio = (body as { audio_data?: unknown }).audio_data;
    if (typeof audio !== "string") {
      throw new Error("the speech has no audio");
    }
    return { name: "reply.mp3", contentType: "audio/mpeg", data: Buffer.from(audio, "base64") };
  }

  // An error names the endpoint and the status, never the request: it carries the key.
  async #call(path: string, init: { headers?: Record<string, string>; body: FormData | string }) {
    const response = await this.#fetch(`${MISTRAL_API}/${path}`, {
      method: "POST",
      headers: { ...init.headers, Authorization: `Bearer ${this.#apiKey}` },
      body: init.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Mistral ${path} answered ${response.status}: ${detail}`);
    }
    return (await response.json()) as unknown;
  }
}
