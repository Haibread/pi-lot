# 0002. Run the voice worker as a service of the stack

- **Status**: accepted
- **Date**: 2026-12-12

## Context

[ADR 0001](0001-drive-the-runner-through-a-local-http-api.md) gave the bot a
local HTTP API for a voice worker outside this repository, running on the
host. The worker is a LiveKit agent: it needs a LiveKit server to carry the
call's audio, a speech-to-text, a fast language model and a text-to-speech,
and it calls the API with its tools and listens to its event stream.

A WebRTC peer reaches the server at the addresses the server offers. Bound to
the host's loopback, a LiveKit server in Compose offers `127.0.0.1`, which
from another container is that container itself.

## Decision

The voice worker lives in this repository, under `voice/`, in Python with
LiveKit Agents, and runs as a Compose service of the stack, beside a LiveKit
server and a page to call from. The three are in the `voice` profile, off by
default.

- `livekit` serves on the host's loopback only and offers `127.0.0.1` to
  peers.
- `voice`, the worker, shares the network namespace of `livekit`, so that
  `127.0.0.1` reaches the server from the worker as from the host, and it
  reaches the bot at `http://pi-bot:8090` on the Compose network.
- `voice-page` serves a static page that joins a call with a link
  `task voice:call` prints. The link carries a LiveKit token signed with the
  keys in `.env`.

The models are hosted: Voxtral Realtime and Voxtral TTS from Mistral, and a
fast model through OpenRouter, Claude Haiku 5.5 by default.

## Consequences

- One `docker compose up` starts the whole voice path, and the worker's
  version moves with the API it calls: a change to the routes or the events
  lands with its client in the same pull request.
- The worker never speaks Matrix: the API stays its only contract with the
  bot, so ADR 0001's API decision stands unchanged.
- The repository gains a second language, Python, with its own toolchain,
  tests and image to scan.
- The worker and the server share their network stack: the worker's ports
  are the server's, and restarting `livekit` restarts the worker's network.
- The call depends on three hosted services, Mistral, OpenRouter and the CDN
  serving the LiveKit client to the page: none of them works offline, and
  what is said in a call leaves the machine for Mistral and OpenRouter.
- Whoever gets a call link can talk to the agent, and so have it run commands,
  until the link expires, an hour after it is printed.
- The API port stays published on the host's loopback, for clients and
  checks outside Compose, though the worker no longer needs it.

## Alternatives considered

- **The worker in a repository of its own**: two pull requests for every
  change to the API, and nothing to tie a worker version to the API version
  it speaks.
- **The worker on the host**, as ADR 0001 assumed: every contributor installs
  a Python toolchain and starts a process beside the stack, and the worker
  reaches the API only through its published port.
- **The worker on the Compose network**, with the server offering its
  container address as well: the browser would reach that address only on a
  Linux host, never through the loopback-only published ports, and not on
  Docker Desktop.
- **Telephony through LiveKit SIP**: a SIP trunk to rent and a phone number to
  secure, for a proof of concept that a browser call covers.
