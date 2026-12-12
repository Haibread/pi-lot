# 0001. Drive the runner through a local HTTP API

- **Status**: accepted
- **Date**: 2026-12-12

## Context

pi-lot is a Matrix bot: every request reaches its agents as a message in a
room, and every result leaves as one. A voice worker, a separate process
outside this repository, needs to start work, follow runs, answer the
agent's questions and open channels, without going through a Matrix client.
The runner (`src/runner.ts`) already holds the queues, runs and questions
apart from Matrix, and publishes each step as an event.

The agent runs inside the bot's container with `bash`: whatever can make it
act can run commands there.

## Decision

The bot serves a small HTTP API, built on `node:http`, when `CORE_API_TOKEN`
is set, and only then. It lists the rooms and their state, opens a channel
the way the lobby does, queues a message, answers a question and streams the
runner's events as server-sent events. Every request carries the token as a
bearer token. The API acts as one allowed user, `CORE_API_OWNER`.

The API listens on every interface of the container, and Compose publishes
its port on the host's loopback only. The voice worker runs on the host.

A message from the API is posted in its room, prefixed with `🎙️`, and
tracked like a Matrix message. It is never taken as the answer to a
question: answers go through their own route.

## Consequences

- A client outside Matrix drives the agents with no Matrix account, and
  Matrix stays the record: the API's messages and the answers to them
  appear in the rooms.
- The bot gains an entry point that is equivalent to shell access in its
  container. Its only protection is the token and the loopback binding.
- The agent can reach the API too: it runs in the same container, and the
  token remains readable in the bot process's initial environment
  (`/proc/1/environ`), even though the bot removes it from the environment
  its commands inherit. A run can thus answer its own questions or open
  channels.
- The API has no replay of events: a client that reconnects reads the
  conversations again. A run's last reply is kept in memory and is lost on a
  restart.
- The routes, the token and the owner are a contract with a client outside
  this repository, so changing them takes a new API version.

## Alternatives considered

- **The voice worker as a Matrix client**: it would have to sync, tell its
  own messages from others' and answer polls, all of it for a client that
  wants a few calls and a stream of events.
- **The API in a separate process**: the runner holds its queues and
  questions in memory, in the bot's process, so a second process would need
  its own channel to them, for no isolation gain, since the agent runs in the
  same container either way.
- **Listening on `127.0.0.1` inside the container**: unreachable from the
  host through a published port.
