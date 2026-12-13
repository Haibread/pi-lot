<p align="center">
  <img src="docs/images/logo-animated.svg" alt="pi-lot logo" width="160">
</p>

# pi-lot

[![quality](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml/badge.svg)](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Haibread/pi-lot/badge)](https://scorecard.dev/viewer/?uri=github.com/Haibread/pi-lot)

A proof of concept: a Matrix bot that hands every message it receives to a
[pi](https://pi.dev) coding agent and posts the agent's answer back in the room.

## Description

The repository is a self-contained development stack: a Synapse homeserver, an
Element Web client and the bot, all started with Docker Compose. Talking to the
bot in a Matrix room is talking to a pi agent that runs inside the bot's
container, on Claude models billed to a Claude subscription through the
[`pi-claude-bridge`](https://www.npmjs.com/package/pi-claude-bridge) provider.

- The bot joins a room when an allowed user invites it, and answers every text
  message an allowed user sends there, as a plain message in the room.
- In the lobby room, pi answers simple requests and opens a dedicated channel,
  with a brief of the conversation, for a topic of its own. Each room has its
  own working directory, and its topic, when an allowed user set it, is read
  as instructions. pi's rules are in [`agent/AGENTS.md`](agent/AGENTS.md);
  edit them, then run `task up`.
- It follows allowlisted spaces: invited to one, it joins every room of the
  space, subspaces included, and the rooms added to it later.
- It reads images too: an image with a caption is a question on its own, and
  an image without one goes with the next message you send.
- When pi needs a decision to go on, it asks in the room, as a poll when
  there are choices, and resumes with your vote or your typed answer.
- While the agent works on a long answer, a single status message, edited in
  place, shows the commands it runs and the files it touches.
- Each room has its own pi session, kept across restarts of the bot. Send
  `!new` in a room to start it on an empty conversation, once the current
  answer is over; a question pi is waiting on is dropped.
- Messages sent while the bot is down are answered once it is back. A run cut
  short by a restart is reported in its room; the next message picks up where
  it stopped.
- You can also call the agent from a browser: a voice agent answers simple
  questions itself, hands the rest to pi in the lobby's channels, reads you
  the questions pi asks and takes your spoken answer, and sums up each result
  as it arrives, while the call lasts.
- The bot does not read end-to-end encrypted rooms.

It is a proof of concept, not a deployable service: the homeserver runs on
`localhost` without federation or TLS. See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design and the reasoning behind it.

## Getting started

### Prerequisites

- [mise](https://mise.jdx.dev/getting_started.html), which installs every
  other tool the repository uses, with its tools on your `PATH`: either
  [activated in your shell](https://mise.jdx.dev/getting-started.html#activate-mise)
  or through [its shims](https://mise.jdx.dev/dev-tools/shims.html), which is
  the way on Windows PowerShell 5.1
- Docker with Compose v2
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code), logged in to
  a Claude subscription, to generate the bot's token
- For voice calls only: a [Mistral](https://console.mistral.ai/) API key and
  an [OpenRouter](https://openrouter.ai/) API key

### Installation

```sh
git clone https://github.com/Haibread/pi-lot.git
```

```sh
cd pi-lot
```

```sh
mise trust
```

```sh
mise install
```

```sh
task setup
```

### Configuration

Copy the example file, then fill it in:

```sh
cp .env.example .env
```

Generate the Claude token and paste it as `CLAUDE_CODE_OAUTH_TOKEN`:

```sh
claude setup-token
```

| Variable                  | Required | Default                      | Description                                                                                          |
| ------------------------- | -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `MATRIX_ADMIN_PASSWORD`   | yes      | —                            | Password of `@admin:localhost`, the account you log in with                                          |
| `MATRIX_PASSWORD`         | yes      | —                            | Password of the bot's `@pi:localhost` account                                                        |
| `MATRIX_ALLOWED_USERS`    | yes      | —                            | Comma-separated Matrix users the bot obeys, such as `@admin:localhost`                               |
| `MATRIX_ALLOWED_SPACES`   | no       | —                            | Comma-separated spaces the bot follows, by room ID (`!abc:localhost`) or address (`#team:localhost`) |
| `MATRIX_LOBBY_ROOM`       | no       | —                            | The lobby, by room ID or quoted address, such as `"#pi-lab-general:localhost"`                       |
| `CLAUDE_CODE_OAUTH_TOKEN` | yes      | —                            | Claude subscription token from `claude setup-token`                                                  |
| `PI_PROVIDER`             | no       | `claude-bridge`              | pi provider of the agent's model                                                                     |
| `PI_MODEL`                | no       | `claude-opus-5-5`            | Model id within that provider                                                                        |
| `STATUS_DELAY_SECONDS`    | no       | `20`                         | Seconds an answer may take before the bot posts the agent's steps                                    |
| `LOG_LEVEL`               | no       | `info`                       | `debug`, `info`, `warn` or `error`                                                                   |
| `LOG_FORMAT`              | no       | `text`                       | `text` or `json`                                                                                     |
| `CORE_API_TOKEN`          | no       | —                            | Bearer token of the [local API](#local-api), which is off without one                                |
| `CORE_API_OWNER`          | no       | —                            | The user of `MATRIX_ALLOWED_USERS` the API speaks for, required with `CORE_API_TOKEN`                |
| `CORE_API_PORT`           | no       | `8090`                       | Port of the API on the host's loopback                                                               |
| `COMPOSE_PROFILES`        | no       | —                            | `voice` starts the [voice calls](#voice-calls) services with the stack                               |
| `LIVEKIT_API_KEY`         | voice    | —                            | Key name of the LiveKit server, any word                                                             |
| `LIVEKIT_API_SECRET`      | voice    | —                            | Secret of that key, at least 32 characters                                                           |
| `MISTRAL_API_KEY`         | voice    | —                            | Mistral API key, for speech-to-text and text-to-speech                                               |
| `OPENROUTER_API_KEY`      | voice    | —                            | OpenRouter API key, for the voice agent's model                                                      |
| `VOICE_LLM_MODEL`         | no       | `anthropic/claude-haiku-5.5` | OpenRouter model of the voice agent                                                                  |
| `VOICE_LANGUAGE`          | no       | `fr`                         | Language the voice agent hears and speaks, as an ISO 639-1 code                                      |
| `VOICE_TTS_VOICE`         | no       | `voice_3141`                 | Voxtral TTS voice                                                                                    |

mise loads `.env` into your shell, and Docker Compose passes these variables to
the bot.

### Usage

Build the whole development environment and start it:

```sh
task dev
```

It registers the `@admin:localhost` and `@pi:localhost` accounts, creates the
`pi lab` space (`#pi-lab:localhost`) with its `general` and `sandbox` rooms,
invites the bot, lifts its message rate limit, makes it a moderator of the space, so it can add the
channels it opens, starts the stack and waits until the bot has joined every
room. It is safe to run again: it only creates what is missing. The space is
followed only when `MATRIX_ALLOWED_SPACES` lists it, as `.env.example` does.

Then:

1. Open <http://localhost:8080> and sign in as `admin` with
   `MATRIX_ADMIN_PASSWORD`. Element and Synapse listen on the host's loopback
   only: open them from the machine that runs the stack.
2. Open the `pi lab` space and write in `general`, the lobby, or `sandbox`.
   Ask the lobby for something substantial, or for a dedicated channel, and pi
   opens one in the space, invites you, and carries on there. The bot shows
   as typing while the agent works, then answers. When an answer takes longer
   than `STATUS_DELAY_SECONDS` and the agent uses tools, the bot first posts a
   status message listing the agent's steps, which it updates as the agent
   works.

The bot follows the rooms you add to the space. Rooms of your own outside it
work too: create one with **end-to-end encryption turned off** and invite
`@pi:localhost`.

To give the bot another space, add its address or ID (_Settings_ → _General_
or _Advanced_ in Element) to `MATRIX_ALLOWED_SPACES`, comma-separated and
quoted (unquoted, `#` starts a comment), run `task up`, and invite
`@pi:localhost` to it. It joins every room the space's members can join;
rooms restricted to invited members need their own invite. It ignores invites
to any other space, and in every room it only answers the users of
`MATRIX_ALLOWED_USERS`.

Follow the bot's logs:

```sh
task logs
```

Stop the stack, keeping the accounts, the conversations and the agent's
workspace:

```sh
task down
```

Delete everything, accounts, rooms, messages, conversations and the agent's
workspace, to start again from `task dev` (it asks for confirmation):

```sh
task dev:reset
```

`task --list` shows every task.

### Voice calls

With `COMPOSE_PROFILES=voice`, the LiveKit keys, the Mistral and OpenRouter
keys and `CORE_API_TOKEN` set in `.env`, `task dev` and `task up` also start a
LiveKit server, the voice worker and a call page, all on the host's loopback.
Then print a call link, valid for an hour:

```sh
task voice:call
```

Open it in a browser on the machine that runs the stack, select **Call** and
allow the microphone. The link holds the token that lets you in: keep it to
yourself, and run `task voice:call` again once it has expired.

On the call:

- ask a simple question, and the voice agent answers it at once;
- ask for real work, and it drafts a channel, reads you its brief word for
  word and opens it once you confirm; pi starts on it there, as in the lobby;
- ask it to pass a message to a conversation by its name, or to list them;
- when pi asks a question, the voice agent reads it to you and passes your
  answer on;
- when a run ends, or fails, the voice agent sums up its result. Results that
  arrive after you hang up stay in Matrix, which notifies you as usual.

Your message shows in the room as `🎙️ …`. Nothing of the call itself is kept,
but what you say goes to Mistral, which transcribes it and speaks the
answers, and to OpenRouter, which runs the voice agent's model.

### Local API

With `CORE_API_TOKEN` set, the bot serves an HTTP API, for a client outside
Matrix: on `http://127.0.0.1:8090`, on the host only, and on
`http://pi-bot:8090` inside Compose, where the voice worker calls it. Every
request carries `Authorization: Bearer <token>`. Whoever holds the token can
have the agent run commands: treat it as shell access.

| Route                                     | Body                     | Does                                                                                                                                                            |
| ----------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/conversations?page=1&perPage=50` | —                        | Lists the rooms the bot is in: name, topic, `lobby` or `channel`, state (`idle`, `running`, `waiting_question`), the waiting question, queue length, last reply |
| `GET /v1/conversations/{id}`              | —                        | One of them, by room ID                                                                                                                                         |
| `POST /v1/conversations`                  | `{ name, topic, brief }` | Opens a channel in the lobby's space, invites `CORE_API_OWNER` and starts the agent on the brief: `201`, or `503` without `MATRIX_LOBBY_ROOM`                   |
| `POST /v1/conversations/{id}/messages`    | `{ text }`               | Posts the text in the room as `🎙️ …` and queues it as the owner's prompt: `202` with `{ queued, runInProgress, position }`. It never answers a question         |
| `POST /v1/questions/{id}/answers`         | `{ text }`               | Answers a waiting question: `204`, or `409` once it is answered                                                                                                 |
| `GET /v1/events`                          | —                        | Server-sent events of every run and question, as they happen, with no replay                                                                                    |

Errors are `application/problem+json`. For example:

```sh
curl -H "Authorization: Bearer $CORE_API_TOKEN" http://127.0.0.1:8090/v1/conversations
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).
