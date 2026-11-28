import { describe, expect, test } from "bun:test";
import { MistralSpeech } from "../src/speech.ts";
import { spokenText, VOICE_LIMITS, Voice } from "../src/voice.ts";
import { fakeVoice, VOICE_NOTE } from "./support.ts";

const KEY = "not-a-real-key";
const REPLY_FILE = { name: "", contentType: "", data: new Uint8Array() };

describe("Voice.hear", () => {
  test("fetches the audio and returns what the speech API heard", async () => {
    const { voice, heard, fetched } = fakeVoice("bonjour");
    expect(await voice.hear(VOICE_NOTE)).toEqual({ ok: true, text: "bonjour" });
    expect(fetched).toEqual([VOICE_NOTE.url]);
    expect(heard).toEqual([
      { name: "voice-message.ogg", contentType: "audio/ogg", data: Buffer.from([9, 9, 9]) },
    ]);
  });

  test("refuses audio over the limits before fetching it", async () => {
    const { voice, fetched } = fakeVoice();
    const long = await voice.hear({ ...VOICE_NOTE, seconds: VOICE_LIMITS.seconds + 1 });
    const big = await voice.hear({ ...VOICE_NOTE, size: VOICE_LIMITS.bytes + 1 });
    for (const result of [long, big]) {
      expect(result).toEqual({
        ok: false,
        error: "The voice message is too long: the hub reads up to 5 minutes or 5 MB.",
      });
    }
    expect(fetched).toEqual([]);
  });

  test("stops reading a body that passes the byte limit, whatever it announced", async () => {
    const limits = { ...VOICE_LIMITS, bytes: 4 };
    const transcribed: unknown[] = [];
    const speech = {
      transcribe: async () => {
        transcribed.push(1);
        return "x";
      },
      synthesize: async () => ({ ...REPLY_FILE }),
    };
    const chunked = new Voice({
      speech,
      limits,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(3));
              controller.enqueue(new Uint8Array(3));
              controller.close();
            },
          }),
        ),
    });
    const announced = new Voice({
      speech,
      limits,
      fetch: async () => new Response("0123456789", { headers: { "content-length": "10" } }),
    });
    for (const voice of [chunked, announced]) {
      expect((await voice.hear({ ...VOICE_NOTE, size: null })).ok).toBe(false);
    }
    expect(transcribed).toEqual([]);
  });

  test("fetches only over https, and says so when the audio or the API fails", async () => {
    const { voice, fetched, fail } = fakeVoice();
    expect(await voice.hear({ ...VOICE_NOTE, url: "http://cdn.discordapp.com/a.ogg" })).toEqual({
      ok: false,
      error: "The voice message could not be fetched.",
    });
    expect(fetched).toEqual([]);
    const missing = new Voice({
      speech: { transcribe: async () => "x", synthesize: async () => ({ ...REPLY_FILE }) },
      fetch: async () => new Response("gone", { status: 404 }),
    });
    expect((await missing.hear(VOICE_NOTE)).ok).toBe(false);
    fail.transcribe = true;
    expect(await voice.hear(VOICE_NOTE)).toEqual({
      ok: false,
      error: "The voice message could not be transcribed.",
    });
  });

  test("fetches only from Discord's CDN hosts, matched exactly", async () => {
    const { voice, fetched } = fakeVoice();
    for (const url of [
      "https://cdn.discordapp.com.example.org/a.ogg",
      "https://evil.cdn.discordapp.com/a.ogg",
      "https://example.org/a.ogg",
      "https://127.0.0.1/a.ogg",
      "https://user@example.org/a.ogg",
    ]) {
      expect(await voice.hear({ ...VOICE_NOTE, url })).toEqual({
        ok: false,
        error: "The voice message could not be fetched.",
      });
    }
    expect(fetched).toEqual([]);
    const media = "https://media.discordapp.net/attachments/1/2/voice-message.ogg";
    expect((await voice.hear({ ...VOICE_NOTE, url: media })).ok).toBe(true);
    expect(fetched).toEqual([media]);
  });

  test("an empty transcript is no message", async () => {
    const { voice } = fakeVoice("");
    expect(await voice.hear(VOICE_NOTE)).toEqual({
      ok: false,
      error: "No words were heard in the voice message.",
    });
  });
});

describe("spokenText", () => {
  test("drops code, addresses and markup", () => {
    const reply = [
      "## Result",
      "**s-1** runs on `dev-1`: see [the log](https://hub.example.org/s-1).",
      "```sh",
      "git push origin main",
      "```",
      "- one _thing_",
      "> quoted",
      "More at https://example.org/x.",
    ].join("\n");
    expect(spokenText(reply, 400)).toBe(
      "Result s-1 runs on dev-1: see the log. one thing quoted More at",
    );
  });

  test("cuts a long reply at the last sentence that fits, or at a word", () => {
    expect(spokenText("One two. Three four five six.", 14)).toBe("One two.");
    expect(spokenText("Short. A sentence that goes on and on", 30)).toBe(
      "Short. A sentence that goes…",
    );
  });

  test("leaves nothing to say for a reply that is all code", () => {
    expect(spokenText("```\nls\n```", 400)).toBe("");
  });
});

describe("MistralSpeech", () => {
  function recording(body: unknown, status = 200) {
    const calls: { url: string; init: RequestInit }[] = [];
    const speech = new MistralSpeech({
      apiKey: KEY,
      transcriptionModel: "voxtral-mini-latest",
      speechModel: "voxtral-mini-tts-3-0",
      voice: "fr_marie_neutral",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return Response.json(body, { status });
      },
    });
    return { speech, calls };
  }

  test("sends the audio as a file with the model, and reads the text", async () => {
    const { speech, calls } = recording({ model: "voxtral-mini-latest", text: " bonjour \n" });
    const text = await speech.transcribe({
      name: "voice-message.ogg",
      contentType: "audio/ogg",
      data: new Uint8Array([1, 2]),
    });
    expect(text).toBe("bonjour");
    const [call] = calls;
    expect(call?.url).toBe("https://api.mistral.ai/v1/audio/transcriptions");
    expect(call?.init.headers).toEqual({ Authorization: `Bearer ${KEY}` });
    const form = call?.init.body as FormData;
    expect(form.get("model")).toBe("voxtral-mini-latest");
    const file = form.get("file") as File;
    expect(file.name).toBe("voice-message.ogg");
    expect(file.type).toBe("audio/ogg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  });

  test("asks for mp3 in the configured voice, and decodes the audio", async () => {
    const { speech, calls } = recording({ audio_data: Buffer.from([7, 8]).toString("base64") });
    const file = await speech.synthesize("Bonjour.");
    expect(file).toEqual({
      name: "reply.mp3",
      contentType: "audio/mpeg",
      data: Buffer.from([7, 8]),
    });
    expect(calls[0]?.url).toBe("https://api.mistral.ai/v1/audio/speech");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      model: "voxtral-mini-tts-3-0",
      input: "Bonjour.",
      voice_id: "fr_marie_neutral",
      response_format: "mp3",
    });
  });

  test("an error names the status, never the key", async () => {
    const { speech } = recording({ message: "Unauthorized" }, 401);
    const error = await speech.synthesize("x").catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("401");
    expect((error as Error).message).not.toContain(KEY);
  });
});
