# 0002. Transcribe and speak voice messages through Mistral's hosted speech API

- **Status**: accepted
- **Date**: 2026-11-28

## Context

Channels pass the hub the owner's attachments normalised, voice messages included, and the hub reads none of them. The owner wants to speak to the hub from Discord and hear a short answer back, in French or in English. The hub's machine may be small and has no GPU; the hub's LLM is reached through Pi and has no audio tool.

## Decision

The hub transcribes voice messages and speaks its replies through a hosted speech API, behind an interface of its own (`packages/hub/src/speech.ts`: `transcribe` and `synthesize`). The provider is Mistral: Voxtral for transcription and for speech, called over HTTPS with a key read from the environment only. Without the key, voice is off and a voice message gets a notice.

The hub fetches the audio itself, within bounds on its size and duration, and the transcript enters the turn queue as the owner's message, marked as transcribed. A reply to a voice message carries a short spoken version as an attached file.

## Consequences

- The owner can talk to the hub from a phone and get a spoken answer, in French or English, with no model to run on the hub's machine.
- Mistral receives the audio of every voice message and the text of the replies it speaks, out of pi-lot's reach, under its retention terms.
- Voice depends on Mistral being reachable and on its model ids, which it retires; the models and the voice are settings, so a retired id is a configuration change.
- Each voice message costs a transcription and a synthesis, billed by Mistral, outside the hub's daily budget.
- A transcription error reaches the LLM as the owner's words; the owner sees what was heard, and a transcript never runs as a command.
- Another provider is a second implementation of the interface, with no change to the hub.

## Alternatives considered

- **OpenAI (gpt-4o-mini-transcribe and gpt-4o-mini-tts):** the same transcription price and a mature API, but API data is kept for 30 days by default, and the models are reported for retirement in 2027.
- **ElevenLabs (Scribe and its TTS):** the most natural voices, but the most expensive speech, and no retention guarantee below its Enterprise plan.
- **A local model (Whisper, Piper) on the hub's machine:** no third party hears the audio, but the hub's machine would need the compute, and the models to install and keep up to date.
