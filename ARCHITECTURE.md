# Architecture

## Overview

Three containers, declared in [`docker-compose.yaml`](docker-compose.yaml): a
Synapse homeserver, an Element Web client, and `pi-bot`, a Node.js process that
is both a Matrix client and the host of the pi agents. With a token set,
`pi-bot` also serves a local HTTP API, through which a client outside Matrix
drives the agents. The `voice` profile adds three more: a LiveKit server, the
voice worker, which is such a client, and the page a browser calls it from.
See [README.md](README.md#usage) for running them.

```mermaid
flowchart LR
  browser["Element Web<br/>(browser, localhost:8080)"]
  client["API client<br/>(host)"]
  caller["call page<br/>(browser, localhost:8070)"]
  page["voice-page"]
  livekit["livekit<br/>(localhost:7880-7882)"]
  voice["voice<br/>LiveKit agent"]
  mistral["Mistral API<br/>Voxtral STT and TTS"]
  openrouter["OpenRouter<br/>voice agent's model"]
  synapse["synapse<br/>(localhost:8008, SQLite)"]
  subgraph bot["pi-bot container"]
    loop["src/main.ts<br/>sync loop"]
    botlogic["src/bot.ts<br/>Bot"]
    runner["src/runner.ts<br/>Runner"]
    api["src/api.ts<br/>ApiServer"]
    agent["src/agent.ts<br/>PiAgent: one pi session per room"]
    cc["Claude Code<br/>(spawned by pi-claude-bridge)"]
  end
  anthropic["Anthropic API"]

  browser -->|"Client-Server API, HTTP"| synapse
  loop -->|"/sync long-poll, HTTP"| synapse
  loop -->|"sync batches"| botlogic
  botlogic -->|"join, send, typing"| synapse
  botlogic -->|"enqueue, run, answer"| runner
  runner -->|"events"| botlogic
  runner -->|"reply(room, prompt)"| agent
  client -->|"HTTP, bearer token, localhost:8090"| api
  caller -->|"HTTP, the page"| page
  caller <-->|"WebRTC audio, 127.0.0.1"| livekit
  voice <-->|"jobs and WebRTC audio, in livekit's network namespace"| livekit
  voice -->|"HTTP and SSE, bearer token, pi-bot:8090"| api
  voice -->|"WebSocket"| mistral
  voice -->|"HTTPS"| openrouter
  api -->|"list, open, post"| botlogic
  api -->|"answers, events"| runner
  agent -->|"in-process SDK"| cc
  cc -->|"HTTPS, subscription token"| anthropic
```

## Components

- **`synapse`** — the reference homeserver, with `server_name` `localhost`, no
  federation and SQLite in the `synapse-data` volume. The accounts are created
  through its shared-secret registration; open registration stays off. Its
  `msc3381_polls_enabled` experimental feature adds the push rules that make
  polls notify.
- **`livekit`** — the LiveKit server of the voice calls, configured by
  [`livekit/livekit.yaml`](livekit/livekit.yaml). It carries the audio
  between the browser and the voice worker, and dispatches every new room to
  the worker. It keeps no state.
- **`voice`** — the voice worker, built from [`voice/`](voice/), in Python
  with LiveKit Agents. It never speaks Matrix: the local API is its only way
  to the agents.
  - [`api.py`](voice/src/pi_lot_voice/api.py) is the API's client, with the
    event stream parsed from server-sent events.
  - [`tools.py`](voice/src/pi_lot_voice/tools.py) holds the voice agent's
    tools, apart from LiveKit: list the conversations, draft then confirm a
    channel, send a message, answer a question. It keeps what a call knows of
    the conversations and their waiting questions.
  - [`relay.py`](voice/src/pi_lot_voice/relay.py) follows the event stream for
    the length of a call, and turns a finished or failed run and a question
    into announcements for the voice agent to speak.
  - [`speech.py`](voice/src/pi_lot_voice/speech.py) takes out what a voice
    should not read: the agents' Markdown before the model sees it, and
    code, file names, paths and links on the way to the TTS.
  - [`agent.py`](voice/src/pi_lot_voice/agent.py) is the LiveKit side: one
    session per call, with Voxtral Realtime transcribing, a fast model through
    OpenRouter answering, and Voxtral TTS speaking.
- **`voice-page`** — the same image, serving
  [the call page](voice/src/pi_lot_voice/web/), which joins the call room
  with the token in its link. It holds no secret.
- **`element`** — Element Web, configured by [`element/config.json`](element/config.json)
  to talk to `http://localhost:8008` only.
- **`pi-bot`** — built from the [`Dockerfile`](Dockerfile):
  - [`src/matrix.ts`](src/matrix.ts) is a minimal Client-Server API client on
    `fetch`: password login, `/sync`, join, room creation and state, send and
    edit, typing, and authenticated media download. It retries a request
    Synapse rate-limits, after the delay Synapse asks for. It holds no state
    beyond the access token.
  - [`src/bot.ts`](src/bot.ts) decides what to do with each sync batch, and
    turns the runner's events into Matrix messages: the status, the answer,
    the questions and their polls. It knows nothing of HTTP or pi: it talks to
    a `ChatApi` and a `Runner`.
  - [`src/runner.ts`](src/runner.ts) knows nothing of Matrix: it holds one
    queue per conversation, runs the `Agent` on a prompt, keeps the questions
    the agent asks until they are answered, and publishes each step of a run
    as an event.
  - [`src/api.ts`](src/api.ts) is the local HTTP API, on `node:http`,
    served only when `CORE_API_TOKEN` is set. It lists and opens
    conversations and posts messages through the bot, and answers questions
    and streams events through the runner. See
    [README.md](README.md#local-api) for its routes.
  - [`src/spaces.ts`](src/spaces.ts) keeps the bot in every room of the
    allowlisted spaces.
  - [`src/channels.ts`](src/channels.ts) creates the channels the lobby opens.
  - [`src/prompts.ts`](src/prompts.ts) loads pi's rules and the room's own,
    and says which kind of room a session is in.
  - [`src/status.ts`](src/status.ts) builds and edits the status message of
    one answer from the agent's tool events.
  - [`src/agent.ts`](src/agent.ts) embeds pi through its SDK, keeps one
    `AgentSession` per room, each with its own working directory, session
    files, instructions and tools, and relays its tool start and end events.
  - [`src/state.ts`](src/state.ts) is what the bot remembers across
    restarts: the sync token, the messages taken in but not yet answered, the
    briefs of channels not yet started, and the run each room has going.
  - [`src/main.ts`](src/main.ts) wires them together and runs the sync loop.

## Data flow

1. `main.ts` long-polls `/sync` with a 30 s timeout and hands each batch to the
   bot, then writes the batch's token. A start resumes from the token it last
   wrote, so messages sent while the bot was down arrive in its first sync.
   Without a token, on the bot's first start, the first sync asks for an empty
   timeline, and the rooms' history goes unanswered. A sync carries at most
   100 events per room; when Synapse truncates a room's timeline
   (`limited`), the bot fetches the events in between from `/messages`, back
   to the previous token, and handles them first.
2. An invite to a room whose sender is in `MATRIX_ALLOWED_USERS` is joined;
   any other room invite is left pending. An invite to a space, recognised by
   the `m.space` type of the create event in its invite state, is joined only
   if the space is in `MATRIX_ALLOWED_SPACES`, whoever sent it.
   For a followed space, the bot reads the whole tree through the
   `/hierarchy` endpoint and joins every room in it, subspaces included, then
   follows those subspaces too. It does this at start-up for every allowlisted
   space, when it is invited to one, and whenever an `m.space.child` event
   arrives in a followed space. Joins are idempotent and serialised; a room it
   may not join, such as one restricted to invited members, is logged and
   skipped.
3. A text message from an allowed user is queued on its room. Each room has
   one queue, in the runner: messages of a room are answered one at a time, in order, while
   different rooms run concurrently. A queued message is recorded as pending
   until its run starts; a start fetches the pending ones again and queues
   them before anything new. One that no longer calls for an answer, because
   it was redacted or its sender left the allowlist, is marked done instead,
   so it is not fetched again at every start. An event already pending or
   answered is ignored,
   so a batch synced again after a crash is not answered twice.
   An image (`m.image`) from an allowed user is downloaded in the same queue
   and sent to the agent base64-encoded, beside the text. An image with a
   caption is a prompt on its own; one without waits in memory for the room's
   next text message. Only PNG, JPEG, GIF and WebP up to the model's size limit
   are accepted; anything else gets a notice in the room. The download stops
   as soon as the declared length, or the bytes read so far, pass the limit.
4. The bot sends a typing notification, refreshed every 20 s, prompts the
   room's pi session, and posts the last assistant text as one or more
   `m.text` messages, with an HTML rendering of the Markdown.
5. Once a run has lasted `STATUS_DELAY_SECONDS` (20 s by default) and used at
   least one tool, the bot posts a status message listing every step so far,
   then edits it (`m.replace`) at most every 2 s with the last 10 steps and a
   count of the hidden ones. At the end it is edited a last time to `✅ Done`
   or `❌ Failed` with the step count and duration, and stays in the room as a
   trace; the answer follows as its own message. A run that is fast, or that
   uses no tool, only shows the typing notification. Each step shows at most
   80 characters of its command or path, with values in the usual shapes of a
   credential masked: an `Authorization` header, a bearer token, a
   `--password`-like option, a `TOKEN=`-like variable, a password in a URL.
6. Every session has the `ask_user` tool. The runner registers the question,
   with an id, then announces it; the bot posts a question with options as a
   poll, an open question as a message, and pauses the typing notification.
   The answer resolves the waiting tool instead of being queued, since the
   queue is held by the run that asked. It is either
   the next text message of the person who started the run, or, from any
   allowed user, a vote in the poll or a reply to the question, in a thread
   or as a reply. Other messages queue as usual. A typed bare number picks
   the option it numbers. The runner takes the first answer to a question and
   ignores any later one. Once answered, or abandoned by an aborted run, the
   poll is ended, which shows its final result. A room holds one question at
   a time: the tool runs sequentially, and a second question while one waits
   is refused.
7. A failed run, including a model error pi reports as a stop reason, is posted
   in the room as `The agent failed: …`.
8. `!new`, alone in a message, starts the room on a new pi session once the
   room's current run is over. The room's earlier session files move to an
   `archive` directory beside them, which pi never continues. `!new` is never
   taken as an answer: a question waiting in the room is abandoned, its poll
   ended, and the tool tells the agent to stop, since its run would otherwise
   hold the queue, and the new conversation, until someone answered.

9. A message sent through the API is posted in its room as `🎙️ …`, with a
   field naming `CORE_API_OWNER` as the user it speaks for, then tracked
   and queued like a message of that user. A start replays it from the
   bot's own event. It is always a prompt, never an answer: a question is
   answered through its own route, and the first answer, from Matrix or the
   API, wins. A channel opened through the API takes the path of
   `create_channel`, with the owner as the requester.

10. A call starts when the page joins the `pi-lot-call` room with a token from
    `task voice:call`. LiveKit dispatches the room to the worker, which starts
    a session there and follows `GET /v1/events`. Once the stream is open, it
    reads `GET /v1/conversations` and announces the questions already
    waiting; it reads them again whenever the stream reconnects, after a
    backoff from 1 to 30 s, since events are not replayed. While the call
    lasts, every `run_finished` is summed up aloud from its reply, as plain
    text cut to 6,000 characters, every `run_failed` is told in a sentence, and every
    `question_asked` is read with its options. The voice agent's tools call
    the API: a channel is opened only by `confirm_channel`, once the brief
    `draft_channel` reads aloud has played to its end. When the
    caller leaves, the session ends, and with it the stream.

On `SIGTERM` or `SIGINT` the API closes, along with its event streams, then
the sync loop stops and queued messages stay pending.
Runs in progress get 15 s to finish; the bot then aborts the others, ends
their status message as `⏹ Interrupted`, ends an open poll as abandoned and
posts a notice in the room. The sessions are disposed and the bot logs out;
Compose allows 30 s. After a crash, the next start does the same from the run
it recorded: it edits the status message from its last recorded text, ends
the poll and posts the notice.

## State and persistence

- **Synapse** owns the accounts, rooms and messages, in the `synapse-data`
  volume.
- **The voice services** keep nothing: a call's transcript, its draft
  channel and what it knows of the conversations live in the worker's memory
  for the length of the call. The session is started with recording off,
  and the model is called with OpenRouter's `data_collection: deny`.
- **`pi-bot-home`** is the bot user's home directory:
  - `workspace/`, the agent's workspace, with one working directory per room,
    named after its room ID;
  - `sessions/`, pi's session files, one directory per room, named the same
    way; pi continues the most recent `.jsonl` file of the room's directory;
  - `state/bot.json`, the bot's own state (`src/state.ts`);
  - pi's agent directory (`.pi/agent/`), where the bridge keeps the records
    that match pi's sessions to Claude Code's, and Claude Code's `~/.claude`,
    which holds those sessions.

## The lobby and its channels

`MATRIX_LOBBY_ROOM` names the lobby, `#pi-lab-general:localhost` in the
development environment. Each room's pi session is created with the rules of
[`agent/AGENTS.md`](agent/AGENTS.md): how to write in a chat, how to triage in
the lobby, how to open a channel and name itself. After them comes what the
room is, the lobby or a dedicated channel, with its topic. The topic is
taken only when its `m.room.topic` event was sent by a user in
`MATRIX_ALLOWED_USERS` or by the bot, which sets the topic of the channels it
creates; any other is ignored and logged. A followed space can hold rooms that
someone outside the allowlist created or moderates, and the topic would
otherwise hand them the agent's instructions. Only the lobby's session has
the `create_channel` tool. Last come the rules of an `AGENTS.md`
in the room's working directory, when there is one, for that room alone.

pi decides itself whether a request is simple, and answers it, or is a topic
of its own. For the latter it calls `create_channel` with a name, a one-line
topic, a brief and optionally its display name there. The bot then:

1. creates the room in the lobby's space (read from the lobby's
   `m.space.parent`), open to the space's members, and invites the requester;
2. sets its own per-room display name when one was given, and adds the room
   to the space as an `m.space.child`, which takes moderator rights in the
   space;
3. records the brief in its state, and writes it, before it answers the
   tool; then, in the new room's queue, posts the brief there and sends it as
   the first prompt of that room's session, so the agent starts on it there,
   in its own working directory;
4. returns the room's `matrix.to` link to the lobby's session, which tells the
   requester the work continues there.

The new room's work runs in that room's queue, so the lobby is free as soon as
the tool returns. Until its run starts, the brief stays in the state like a
pending message: a start replays it before the room's pending messages.

## Design decisions

- **Conversations are pi's own session files.** pi already writes a session
  as JSONL, and the bridge resumes the matching Claude Code session from its
  records after a restart, so the bot only picks the file: one directory per
  room, outside the workspace, so that the room's commands and searches do not
  run into it.
- **The sync token and the pending messages are one file**, written after each
  batch, whole, through a rename. A crash leaves them consistent: a message is
  either still to be answered or already taken in, never lost between them.
- **A channel's brief is kept in the state until its run starts**, rather
  than `create_channel` being refused while the bot stops. By the time the
  lobby hears of the channel, the brief survives a stop during the grace
  period, which skips queued work, and a crash alike; refusing the tool would
  cover only the first, and the lobby would still announce a room left empty.
- **The runner knows no chat platform.** Queues, runs and questions are the
  same whatever carries the messages, so they live apart from Matrix, behind
  ids the runner treats as opaque strings: a conversation is a room ID. The
  bot subscribes to the runner's events: `run_started`, `run_progress`,
  `question_asked`, `question_resolved`, `question_abandoned`, and one of
  `run_finished`, `run_failed` or `run_interrupted`. A conversation has no
  end of its own, only runs, one per prompt.
- **The runner awaits its listeners**, except for progress, before going on.
  A room's next run thus starts only once the previous answer is posted, and
  the agent gets an answer only once the poll is ended. A listener that fails
  is logged and changes nothing to the run, except when announcing a
  question: no one would see it, so the question fails.
- **The bot's state is all Matrix.** The sync token, the event IDs taken in,
  a run's status and poll events, and the briefs replayed into a room are
  the bot's; the runner keeps nothing on disk, and its questions live in
  memory.
- **The API drives the runner from inside the bot's process**, as recorded
  in [ADR 0001](docs/adr/0001-drive-the-runner-through-a-local-http-api.md):
  the queues and questions it acts on live there.
- **The API speaks for one allowed user**, `CORE_API_OWNER`, rather than
  taking a sender per request: the token is the only identity it checks.
  The token is compared through SHA-256 digests with `timingSafeEqual`, so
  neither its content nor its length shows in the response time.
- **An API message is a Matrix message.** Posting it in the room shows what
  the answer replies to, and makes it survive a crash as any pending
  message does, from its event ID. Its sender is a field of the bot's own
  event, which a start trusts only when the user is still allowed.
- **The API's events leave tool arguments out**: a command can hold a
  credential, and the status message masks them while the stream would
  not. Events are not replayed: a client that reconnects reads the
  conversations again.
- **The voice worker is a service of the stack, in this repository**, as
  recorded in
  [ADR 0002](docs/adr/0002-run-the-voice-worker-as-a-service-of-the-stack.md):
  it changes with the API it calls, in the same pull request.
- **The worker shares the network namespace of `livekit`.** LiveKit offers
  WebRTC peers a single address, `127.0.0.1`, which reaches the server from
  the host through the loopback-only published ports and, in the same
  namespace, from the worker. On the Compose network, the worker would get a
  container address the browser cannot reach on every platform.
- **The voice agent is a separate, fast model**, not pi: it answers at the
  pace of a conversation and hands anything heavier to pi's channels, which
  run in parallel. It is Claude Haiku 5.5 through OpenRouter, with reasoning
  off and the fastest provider first, chosen for its price and its tool use;
  `VOICE_LLM_MODEL` takes any OpenRouter model with tools. Every request asks
  OpenRouter to cache the prompt (`cache_control`): a call sends the same
  instructions, tools and growing history dozens of times, and Anthropic
  models bill a cached prefix at a tenth of the input price. Speech goes
  through Mistral: Voxtral Realtime transcribes as the caller speaks and
  detects the end of their turn itself, so the worker runs no voice activity
  model, and Voxtral TTS speaks the answer as the model writes it.
- **A reply is capped at 1,024 tokens.** A spoken answer, or a brief,
  takes a few hundred; some providers let a model loop up to its
  limit, which takes minutes and costs cents before anything is said.
- **What the relay announces stays in the call's history**: the event, a
  question with its options, a result's text or an error, is added as a
  system message before the reply is asked for. A model that finds its own
  words with no source takes them for something it made up, and says so on
  the next turn; it also could not come back to a result's details. How to
  speak the event is an instruction for that reply only, which Haiku follows
  with the right tools more often than when it is kept too. The history is
  only ever appended to, so the cached prefix of the prompt still holds.
- **Markdown is taken out twice**, since a prompt alone does not stop a
  model from reading a path or a command aloud. Before the model, an
  agent's reply and a conversation's last reply lose their syntax, links
  keep their text or their host, a path is cut to its file name, and code
  blocks and commands become `[code]`: a spoken summary never needs the code
  itself, which stays in Matrix. A file name or an identifier keeps its
  backticks, which keep the model from reading it, where a bare marker such
  as `[file]` reads to Haiku as a broken answer it refuses to sum up. Before
  the TTS, after the model, the text loses code blocks, code spans that hold
  code or a file, file names, paths and URLs, then LiveKit's own filter takes
  the remaining syntax off; that pass works word by word, so speech still
  starts with the first words. A brief the worker reads back itself skips
  that pass and is spoken whole, file names and links included: what the
  caller confirms is what the agent receives.
- **A channel is opened in two calls**, `draft_channel` then
  `confirm_channel`, rather than one call the prompt asks the model to hold
  back: the brief is read back by construction, and the API puts no guard on
  opening channels.
- **The worker reads the brief itself**, with `say`, rather than the model:
  every model paraphrases a brief it is asked to read word for word, keeping
  about half of its words, so the caller would confirm something other than
  what the agent receives. The model says it will read the brief for the
  caller to confirm, then drafts, and `draft_channel` asks for no reply after
  the reading: a model that speaks once the tool returns sums the brief up
  again, even when told not to. `confirm_channel` refuses a brief whose
  reading was interrupted, or was not the last drafted.
- **A conversation is named, not numbered**, in the tools: the caller says
  its name, which the worker matches ignoring case and punctuation, exactly
  first and then as part of a name, and refuses when several match. A
  question is answered by its conversation, since a room holds one at a time.
- **The call page holds no secret.** `task voice:call` signs a token with the
  LiveKit keys of `.env`, for the call room only and an hour, and puts it in
  the link's fragment, which the browser never sends to a server. The page
  loads the LiveKit client from jsDelivr, pinned by its integrity hash, under
  a content security policy that allows nothing else.
- **The API serves no OpenAPI document.** It is a handful of routes on
  `node:http`, with no framework to generate one, and a hand-written copy
  would drift; the README lists the routes.
- **A run cut short is reported, not resumed.** A restart is often a fix or a
  deployment; replaying a run would re-run its commands unasked. The session
  holds the interrupted turn, so the next message resumes with the whole
  context.
- **What the agent writes into a session file runs nothing and sets no
  rule.** The agent can rewrite its session files and the bot's state, as it
  can its workspace. A session still loads no extension, skill or context
  file; pi rebuilds the system prompt from the bot's rules at every run and
  records the difference, so a forged rules section does not survive the next
  prompt; and the session is created with the configured model, which wins
  over a model the file records.
- **pi runs in-process, through the SDK**, rather than as a `pi --mode rpc`
  child per room. The bot gets typed access to sessions, messages and errors,
  and needs no JSON protocol of its own. The session is built with
  `createAgentSessionServices`, which registers the providers that extensions
  declare before the default model is resolved; `createAgentSession` resolves
  the model first, so `claude-bridge` would not be found there.
- **`pi-claude-bridge` is an npm dependency**, loaded with
  `additionalExtensionPaths`, and the settings are in memory. The bot reads no
  `~/.pi/agent/settings.json`, and the bridge's version is pinned in
  `package-lock.json` instead of installed by pi at start-up.
- **pi discovers nothing on disk.** A session is built with `noExtensions`,
  `noSkills`, `noPromptTemplates` and `noContextFiles`, and ignores any
  `SYSTEM.md`; the bot reads the room's `AGENTS.md` itself. pi would
  otherwise load extensions, skills and rules from its agent directory and
  from the room's directory and every parent, all of which the agent can
  write: an extension planted there would run inside the bot's process, and
  an `AGENTS.md` in the workspace would steer every room.
- **The Matrix client is hand-written** rather than a Matrix SDK. The bot
  needs a handful of endpoints. The SDKs bring end-to-end encryption machinery, which
  includes native modules, and the bot does not use it.
- **No end-to-end encryption.** Reading encrypted rooms requires a device with
  its own keys and cross-signing. Instead, the bot posts one notice per
  encrypted room asking for an unencrypted one.
- **Answers are plain messages in the room**, not threads. Each one carries
  the agent's Markdown as `body` and its HTML rendering, from
  [`src/format.ts`](src/format.ts), as `formatted_body`. The HTML is not
  sanitised by the bot: Matrix clients sanitise `formatted_body` before
  displaying it. A long answer is split at line boundaries into
  messages of at most 8,000 characters; a code block cut in two is closed at
  the end of one message and reopened, with its language, in the next, since
  each message is rendered on its own.
- **Questions with options are MSC3381 polls, in their unstable
  `org.matrix.msc3381.poll.*` form.** Element Web renders that form and
  sends its votes in it; it shows a stable `m.poll.start` as an event it
  cannot load. The poll's text fallback numbers the options, so a client
  without polls still shows them and a typed number still answers. A poll
  takes no free text, so the bot also takes a typed answer: options guide
  the person rather than restrict them.
- **The status message is edited, not repeated.** Matrix clients do not
  notify for an edit, so a long run makes two notifications, the status and
  the answer, whatever its number of steps. Edits are batched because a burst
  of file reads would otherwise send one event per read.
- **pi triages, not the bot.** The lobby's session decides with a tool rather
  than a classifier ahead of it: it has the conversation in front of it, and
  the tool is ordinary pi machinery. `create_channel` exists in the lobby
  only, so channels do not open channels of their own.
- **The rules are a Markdown file, not code.** `agent/AGENTS.md` follows the
  convention most coding agents read, and says nothing specific to one model,
  so the model can change without rewriting them. The bot reads it at
  start-up: an edit applies after `task up`.
- **Room settings are read when a session starts.** The topic and the room's
  `AGENTS.md`, and so the instructions, apply from the room's first message
  after the bot starts: a later change applies after a restart.
- **The agent runs inside the bot's container.** pi's tools include `bash`, so
  whoever can talk to the agent can run commands; the container boundary and
  the allowlist are what limit that. The container drops every Linux
  capability, sets `no-new-privileges` and mounts its root filesystem
  read-only, so a command can change nothing in the image. It writes to the
  `pi-bot-home` volume and to a tmpfs `/tmp` only: the heartbeat file, Node's
  compile cache, pi's truncated tool output and Claude Code's scratch files.
  The image ships `git` and `ripgrep` but no npm: its bundled `tar` has CVEs
  that no npm release fixes.
- **Synapse, Element, the API, LiveKit and the call page are published on
  the host's loopback only.** Docker writes its own rules for published ports, ahead of the host
  firewall, and nothing has TLS: bound to `127.0.0.1`, none is reachable
  from the network. The API listens on every interface inside the
  container, since a published port reaches the container's own address,
  not its loopback.

## Invariants and constraints

- The bot only answers users in `MATRIX_ALLOWED_USERS`, in any room. It joins
  rooms on their invitation, and spaces only from `MATRIX_ALLOWED_SPACES`: no
  one else can make it join a room or spend the Claude subscription.
- The bot never leaves a room: removing a space from the allowlist stops it
  joining new rooms there, not answering in the rooms it is in.
- A room's pi session never runs two prompts at once: the runner, from the
  room's queue, is the only caller of `PiAgent.reply`.
- Node runs the TypeScript sources directly through type stripping, so the
  code uses erasable syntax only (`erasableSyntaxOnly` in
  [`tsconfig.json`](tsconfig.json)).

## Limitations

- The agent can read its own environment, which holds the bot's Matrix
  password and the Claude token. The bot removes `CORE_API_TOKEN` from the
  environment its commands inherit, but the agent can still read it from
  the bot process's initial environment, `/proc/1/environ`, and reach the
  API from inside the container: a run can answer its own questions or open
  channels.
- What the API reports of a conversation's last reply is kept in memory,
  and is empty after a restart until the next answer.
- Working directories are not isolated: every room's agent runs as the same
  user and can read and write the other rooms' directories.
- Encrypted rooms are not supported.
- The agent can edit any room's session file, and so put words in that
  room's history, as it can write any room's `AGENTS.md`. It can also edit
  the bot's state to have it answer an old message again.
- The homeserver serves `localhost` only: no federation, no TLS.
- A call is made from a browser on the machine that runs the stack: LiveKit
  offers no other address, and there is no telephone number.
- The voice agent announces a result only while a call lasts; it neither
  remembers one between calls nor keeps a history of what was said.
- A call needs Mistral, OpenRouter and jsDelivr: what is said leaves the
  machine for the first two, and none of them is available offline.
- The voice worker answers every room created on the LiveKit server, and the
  call link is the only thing that stands between a caller and the agent's
  commands, for the hour it is valid.
