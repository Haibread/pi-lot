# Architecture

## Overview

pi-lot is a hub that a user talks to from a chat, and a worker service on each workstation that runs Pi sessions for it. The hub decides where a message goes; the workers run the work. Workers connect out to the hub, and so do its Discord bot and the terminal client; the hub calls Mistral's speech API for voice messages. The hub is the only component that listens on the network.

```mermaid
flowchart LR
  browser["web client<br/>packages/web"]
  terminal["terminal client<br/>packages/terminal"]
  discordapi["Discord"]
  mistral["Mistral speech API"]
  subgraph hubproc["hub process (packages/hub)"]
    server["server.ts<br/>+ channels/web.ts, channels/terminal.ts"]
    discord["channels/discord.ts"]
    hub["hub.ts<br/>turn queue"]
    voice["voice.ts<br/>+ speech.ts"]
    agent["agent.ts<br/>Pi SDK session"]
    registry["registry.ts"]
  end
  subgraph ws1["workstation"]
    worker["worker<br/>packages/worker"]
    pi["pi --mode rpc"]
  end
  browser -->|"WebSocket /client, JSON"| server
  terminal -->|"WebSocket /terminal, bearer token: message, follow, send"| server
  discord -->|"gateway WebSocket + HTTP API, outbound"| discordapi
  server -->|"channel.ts contract"| hub
  discord -->|"channel.ts contract"| hub
  hub -->|"prompt with state"| agent
  hub -->|"voice messages, replies to speak"| voice
  voice -->|"HTTPS, outbound"| mistral
  agent -->|"create_session, send_to_session, abort_session"| registry
  worker -->|"WebSocket /worker, outbound, signed challenge"| server
  registry -->|"session.create, .send, .abort"| worker
  worker -->|"JSONL over stdin/stdout"| pi
```

## Components

### `packages/protocol`

The messages exchanged between hub and worker, and between the web client and the hub, as zod schemas. Every hub ↔ worker message is an envelope carrying the protocol version, an id and a per-connection sequence number. A message with another version, an unknown type or a body that fails its schema is rejected at parse time, on both sides.

Hub → worker commands: `hub.challenge`, `hub.pending`, `hub.welcome`, `link.ack`, `session.create`, `session.send`, `session.abort`. Worker → hub events: `worker.hello`, `link.ack`, `session.started`, `session.activity`, `session.finished`, `session.interrupted`, `session.error`.

A terminal sends three of the web client's inputs, `message`, `session.follow` and `session.send` (`TERMINAL_INPUTS`), and gets `reply`, `queued`, `notice`, `error`, `sessions` and `activity` back (`TerminalOutput`).

Web client → hub: `message`, `workstation.decide`, `session.send`, `session.abort`, `session.follow`. Hub → web client: `reply`, `notice`, `queued`, `error`, `workstations`, `sessions`, `activity`.

### `packages/hub`

One process, holding everything the hub knows in memory.

- [`server.ts`](packages/hub/src/server.ts) serves the web client, the `/auth/*` routes, and three WebSocket endpoints. `/worker` sends each new connection a random challenge and admits it as the workstation its key was approved as (see `workstations.ts`); `/client` accepts one only from the hub's public origin and with a signed-in session cookie, and makes it a web conversation ([`channels/web.ts`](packages/hub/src/channels/web.ts)); `/terminal` accepts one with a terminal token in its `Authorization` header (see `terminals.ts`), never in its URL, and makes it a terminal conversation ([`channels/terminal.ts`](packages/hub/src/channels/terminal.ts)). Every `POST` and `DELETE` must come from the public origin too. A browser's `session.send` (with its delivery, steer or follow-up) and `session.abort` go straight to the registry, past the LLM, as its workstation decisions do. A terminal's `message` goes to the hub as a browser's does, and its `session.follow` and `session.send` take the same path as a browser's; any other input from a terminal is refused with an error and logged, so a terminal cannot decide on a workstation or abort a session. A second worker connection under a name already connected replaces the first. With `--dev-no-auth`, `/client`, `/terminal` and the `/auth` routes take every request as the owner's, refuse every passkey route, and serve only requests whose `Host` is the public URL's.
- [`auth.ts`](packages/hub/src/auth.ts) signs the owner in with a passkey (WebAuthn, through SimpleWebAuthn). While no passkey is registered, the hub holds a one-time setup token and prints a link carrying it in the URL fragment; that link registers the first passkey, and the token is gone after it. Every sign-in is a passkey assertion with user verification, against a challenge that is used once and lives five minutes; anyone can ask for one, so at most 32 sign-in challenges wait at once and a new one drops the oldest. A sign-in opens a session: a random token in an `HttpOnly`, `SameSite=Strict` cookie, `Secure` when the public URL is `https`, stored hashed with a 30-day expiry and the passkey that opened it. When a session ends with a sign-out, the server closes its WebSocket connections. Creating a terminal token spends a fresh passkey assertion (`/auth/confirm`, then `takeConfirmation`), since a token outlives the session that creates it; revoking one takes a session only, since it only takes access away.
- [`terminals.ts`](packages/hub/src/terminals.ts) holds the terminal tokens. A token is `pilot_t_` and 32 random bytes in base64url, returned once to the browser that creates it (`POST /auth/terminals`, with a name of one line and at most 64 characters, at most 20 tokens); the store keeps its SHA-256 hash, its name, when it was created and when it last connected, and the passkey of the session that created it. `GET /auth/terminals` lists them with whether each is connected, `DELETE /auth/terminals/<id>` revokes one, and the server closes that terminal's connections at once. A token signs nothing in: it opens `/terminal` and no `/auth` route or `/client`. `/terminal` refuses a request that carries an `Origin` header, as every browser's WebSocket does, and checks the token again once the socket opens, so a revocation between the upgrade and the open is not missed.
- [`workstations.ts`](packages/hub/src/workstations.ts) decides which keys may connect. A worker answers the challenge with its Ed25519 public key and a signature over the challenge and its name. A valid signature from an unknown key becomes a pending request, shown in the browser with an eight-character code derived from the key, and its connection is held open; approving it lets that connection in at once, under the name and role stored with the key. A rejected or revoked key is refused at every later connection. At most ten requests wait at once.
- [`store.ts`](packages/hub/src/store.ts) is the hub's SQLite file in its state directory: the passkeys (public key, signature counter, when added and last used), the web sessions (with the passkey that opened each), the workstations (public key, name, code, role, status), the Discord thread of each session and the terminal tokens, hashed.
- [`registry.ts`](packages/hub/src/registry.ts) holds the connected workstations, the directories each allows, and the sessions with their status. It also knows the names of the enrolled workstations, which `server.ts` gives it from `workstations.ts`, so a workstation that has not connected since the hub started is offline rather than unknown. It is the only code that sends commands to workers, and it refuses a session on an unknown or offline workstation, or in a directory the workstation does not allow.
- [`agent.ts`](packages/hub/src/agent.ts) is the hub's LLM: a Pi SDK session kept in memory for as long as the hub runs (a provider extension may write the conversation to disk, see `providers.ts`), with an empty resource loader (no extensions, skills, prompt templates or context files), the built-in system prompt and three tools of its own, `create_session`, `send_to_session` and `abort_session`, answered by the registry, which tells it the workstation, the directory or the session it refused. It has no tool that reads files, runs commands or fetches pages. Pi's compaction keeps its context within the model's window.
- [`providers.ts`](packages/hub/src/providers.ts) loads the Pi extension modules the configuration names (`--provider-extension`) for the model providers they register, into the model runtime the hub's session uses. It refuses an extension that registers anything else the session would see (a tool, command, flag, shortcut, renderer or MCP server) or no provider, and the hub then exits with nothing registered. The extensions' event handlers are never connected, so none of them runs during the session's turns; the hub logs which it left out.
- [`isolation.ts`](packages/hub/src/isolation.ts) prepares the hub's process before any extension loads. It moves the process into the session's empty directory, where a provider whose `session_start` handler is not connected starts its model, and removes `PI_LOT_DISCORD_TOKEN` and `PI_LOT_MISTRAL_API_KEY` from its environment, which every process it starts inherits. With an extension loaded, it points `CLAUDE_CONFIG_DIR` at `claude-code` in the state directory, whatever the environment says, so a provider that runs Claude Code, such as pi-claude-bridge, loads none of the owner's Claude Code settings, hooks, plugins, MCP servers or `CLAUDE.md`. It writes that directory's `settings.json` with `disableAllHooks` and a deny rule, which holds under any permission mode, for each built-in tool name Claude Code 2.1.321 publishes (`BUILTIN_TOOL_NAMES` of its Agent SDK) and a few that list leaves out, and removes the transcripts of earlier starts from its `projects/`. pi-claude-bridge 0.13.0 runs Claude Code with no built-in tool and serves it the session's tools over MCP, so with that version the hub's three tools are the only ones its model can call; the deny rules are a second line should a later version change this, and the SDK says its list is not complete. A `*` deny cannot stand in for the list: Claude Code applies it to the bridge's MCP tools too, whatever an allow rule says. `providers.ts` reads the package each extension comes from, and the hub warns when it loads a pi-claude-bridge other than 0.13.0.
- [`channel.ts`](packages/hub/src/channel.ts) is the contract every channel adapter meets. An adapter turns what the owner sends into a normalised message (channel, user, text, attachments, each with its kind, `voice`, `image` or `file`, and the size and duration the channel announces) and passes only the owner's; the hub answers with neutral output (text with optional choices and files, notices, queue positions, errors, and the session list for a live conversation) on a conversation, which declares what its channel can show: buttons, files, Markdown, a length limit, and whether it is live. `fitReply` brings a reply down to those capabilities: choices become a numbered list without buttons, files become their names, and a text over the limit is cut, attached whole where files are supported.
- [`channels/web.ts`](packages/hub/src/channels/web.ts) is the web adapter: each signed-in `/client` socket is a live conversation, its output the JSON the web client reads.
- [`channels/terminal.ts`](packages/hub/src/channels/terminal.ts) is the terminal adapter: each `/terminal` socket is a live conversation, so it gets the session list and can follow a session. It passes on the hub's replies as plain text (a reply's choices as a numbered list), the queue position, the notices, errors, session list and activity. A terminal the owner writes to the hub from becomes the conversation they last wrote from, which the hub's notices then go to. Its conversation carries the turn mark `terminal`, which the hub sets on the session turn its messages to a session start or steer.
- [`channels/discord.ts`](packages/hub/src/channels/discord.ts) is the Discord adapter, over a gateway interface that [`channels/discord-js.ts`](packages/hub/src/channels/discord-js.ts) implements with discord.js. It listens to the owner in direct messages and in the server channels the configuration lists, and each such channel is a conversation; a thread takes the authorization of the channel it was started in, so the owner may write in one and nobody else is heard. A session started from a channel gets a thread of its own there (a direct message cannot hold threads, so a session started there has none): the adapter creates it in the channel's message order, `hub.ts` sends that session's notices and result to it instead of to the conversation last written from, and the owner's message in it goes to the session through `hub.sendToSession`, by code, never through the LLM. The thread-to-session link is kept in the hub's store: at startup the adapter restores each link and has `hub.resumeSession` route the session's output to its thread again, and a link whose session the hub no longer runs (ended, lost or unknown) is dropped then. When Discord refuses the thread, the session's output goes to the channel. Anyone else's message or click, and the owner's anywhere else, is ignored without a reply. An audio attachment is passed as a `voice` attachment, with its size and, for a Discord voice message, its duration; in a session's thread no attachment is read, and the owner gets a notice saying so. Replies go back to the channel the message came from, one message at a time in the order the hub produced them, cut at 2000 characters with the full text attached, and with the spoken version of a reply to a voice message attached as `reply.mp3`. Each button's id carries the request id, the answer and the command hash, and a click from the owner hands them to `hub.ts` unchanged, as the web interface's answer is: a button left from an earlier request matches no pending hash and does nothing. The message is edited to show the outcome once the workstation settles it. A reply's choices are buttons, and clicking one sends its label as the owner's message. No message the bot sends parses mentions. Text the hub's code did not write is escaped: notices show as written, and in the LLM's replies a masked link shows the address it points to. A Discord the hub cannot reach is logged and leaves the hub running for the web interface: the adapter retries the start with a delay that doubles from one second to five minutes, and `hub.ts` shows every live conversation a notice while Discord is down, and another when it is back. Once connected, discord.js reconnects a dropped gateway by itself.
- [`hub.ts`](packages/hub/src/hub.ts) runs one turn at a time. Each turn's prompt is built by code: the registry's state, then the session results received since the last turn, then the user's message. The reply goes to the conversation the message came from; a notice goes to the conversation the owner last wrote from, or to all when there is none. A session the agent starts during a turn gets its place from that turn's conversation (a Discord thread), through the registry's `onCreated`. It sends every live conversation the list of sessions (workstation, directory, label, status, cost, last result, turn, context use) when it connects and after each change, one list per tick; a new turn or context use from a session's activity sends a list at most once a second. It reads one voice message per message, when it has a speech API (`voice.ts`), and no other attachment: those get a notice saying so, and so does a voice message on a hub without one. A voice message is heard in the turn queue, so the owner's messages keep their order: its transcript, after the text typed beside it, becomes the turn's message, marked `(transcribed)` in the prompt and the conversation; the owner gets a notice of what was heard, and an error when nothing could be, and the text typed beside it, if any, goes on alone. The reply to it carries its spoken version as a file; when speech fails, the reply goes as text with a notice. Which conversation a session's notices go to is held by this code, not by the agent's session.
- [`speech.ts`](packages/hub/src/speech.ts) is the speech API the hub talks to: an interface that transcribes an audio clip and synthesizes text into an audio file, and its Mistral implementation over HTTPS, Voxtral for both, with the models and the voice as settings. The key goes in the request's `Authorization` header and nowhere else: an error names the endpoint and Mistral's status. It is the one provider ([ADR 0002](docs/adr/0002-transcribe-and-speak-voice-messages-through-mistral.md)); another is a second implementation of the interface.
- [`voice.ts`](packages/hub/src/voice.ts) bounds what the hub hears and says. A voice message announced over 5 minutes or 5 MB is refused before it is fetched; otherwise the audio is fetched over https only, from Discord's CDN hosts (`cdn.discordapp.com`, `media.discordapp.net`, matched exactly) and from no other address, without redirects and within 30 seconds, and reading stops past 5 MB whatever length it announced. The spoken version of a reply is its text without code blocks, inline code marks, links' addresses, bare URLs and Markdown markup, cut at the last sentence that ends within 400 characters (about thirty seconds), or at a word when none ends past half of them; a reply with nothing left to say is not spoken. It logs the sizes and timings of what it hears and says, never the words.
- [`activity.ts`](packages/hub/src/activity.ts) keeps, in memory, what each session has been doing: its last 200 events, its context use and its current or last turn, with the mark of a turn a terminal's message started or steered: a steer marks the running turn at once, a message to a settled session or a follow-up marks the next turn to start, and a marked turn stays marked. `hub.ts` sends a live conversation that follows a session (`session.follow`) a snapshot of it, then each batch the workstation reports, and nothing of it to the LLM. A session's turn and context use also go out with the session list, so every session row can show them.

### `packages/worker`

A service on each workstation. It connects to the hub, answers its challenge with `worker.hello` (name, public key, signature, allowed directories, Pi version, its sessions), and runs each session as its own `pi --mode rpc` subprocess.

- [`identity.ts`](packages/worker/src/identity.ts) holds the workstation's Ed25519 private key, created on first start in its state directory with mode 0600; it refuses a key file others can read. The signature payload and the code derivation are shared with the hub through `@pi-lot/protocol/identity`, kept out of the package index so the browser bundle never pulls `node:crypto`.
- [`connection.ts`](packages/worker/src/connection.ts) keeps the WebSocket to the hub open, reconnecting with exponential backoff. It acts on hub commands only after `hub.welcome`, and logs its code while the hub holds it pending.
- [`sessions.ts`](packages/worker/src/sessions.ts) checks every requested directory itself against its allowed directories, symlinks resolved, and launches Pi with project-local Pi files ignored (`--no-approve`). A read-only session runs in place with the read tools (`read`, `grep`, `find`, `ls`); any other session in a git repository runs in a worktree of its own ([`worktrees.ts`](packages/worker/src/worktrees.ts)), on a branch `pi-lot/<session id>` cut from `origin/HEAD` (or `HEAD` without a remote), under the worker's worktree directory. It reports the last assistant message when Pi settles.
- [`activity.ts`](packages/worker/src/activity.ts) turns a session's Pi events into `session.activity` batches: each tool call when it starts and when it ends (the tool, its input on one line, the first lines of its output, whether it failed), each assistant message, the turn's start and end, and the context use from `get_session_stats`. Every text is truncated. A batch goes at most once a second per session. While the hub is unreachable or more than 100 messages wait in the queue, the batch stays in memory, holding the newest 100 events and counting the ones it drops.
- [`rpc.ts`](packages/worker/src/rpc.ts) drives one Pi subprocess over its JSONL protocol.

### `packages/terminal`

A command-line client run on a workstation: `list` prints the hub's sessions, `follow <session>` prints what the session does as it runs and sends it each line typed, as a steer or, with `--follow-up`, a follow-up, and `chat` sends each line typed to the hub as a message and prints its replies, its queue position and its notices. It reaches `/terminal` on the hub's public URL (`wss://` behind `https://`; plain `ws://` only to `localhost` or a loopback address, since it would carry the token in clear), with its token from `PI_LOT_TERMINAL_TOKEN` or from a file it refuses when others can read it, sent in the `Authorization` header and never printed. Session output and the hub's replies, which can carry text a session wrote, show each control character as its code, so text a session wrote cannot move the cursor, rewrite earlier lines or set the terminal's title, and are quoted under a `│` margin apart from the client's own lines. It does not reconnect: a closed connection, a refused or revoked token, ends it with a message.

### `packages/web`

A React application, bundled and served by the hub. Inside a frame it renders a link to open it in a tab and nothing else, so another page cannot lure clicks onto it. It first asks `/auth/state`, and shows the passkey registration or the sign-in until the browser is signed in. Then it is built around following and unblocking sessions, with the conversation with the hub secondary:

- a header with the connection, the spend of the sessions the hub knows and a **Chat** button with the unread count; on a desktop, a rail with **Needs you** (pending enrolments) above the workstation → session tree; on a phone, three tabs instead;
- the screens, one per address fragment: `#overview` (needs you, active sessions with the first line of their last event, machines, spend, the hub's replies), `#live/<session>` (the session's tool calls and assistant text as they come, where it runs, the turn's duration and whether a terminal started it, its context use, **Steer** or **Follow-up**, **Abort**), `#workstations` (the workstations, the terminal tokens, created after a passkey confirmation, shown once and revoked there, and the sessions), `#enrol/<code>`, `#reply/<n>`;
- the chat as a drawer on the right on a desktop, and as a full-screen sheet on a phone.

Statuses are a shape and a word, never a colour alone; the colour only speeds up the scan: a green disc for running, an orange diamond for what needs the owner, a red cross for failed or lost, a slate tick for exited, a ring for idle, a dashed square for offline. The palette is a set of tokens at the top of [`style.css`](packages/web/src/style.css), each holding its light and its dark value through CSS `light-dark()`, so one declaration serves both themes and the page needs a browser from 2024 or later; the page follows the system's theme unless the header's switch picks one. Actions are indigo, and a tool call's Lucide icon sits on a tint of its kind. What a session wrote (its tool calls and their output, its messages, its last result) only appears as text in a dashed frame labelled "session output · untrusted". An enrolment is a separate sheet labelled "not session output": the workstation's name, its Pi version and the code to compare, then **Reject** and **Approve … as Dev**, and Enter on the approve button does nothing.

## Data flow

### A message from the chat

```mermaid
sequenceDiagram
  participant C as channel (web, Discord)
  participant H as hub
  participant A as hub agent
  participant W as worker
  participant P as pi --mode rpc
  C->>H: message
  H->>A: state + pending results + message
  A->>H: create_session(workstation, cwd, prompt)
  H->>W: session.create
  W->>P: spawn, prompt
  A-->>H: reply text
  H-->>C: reply
  P-->>W: agent_settled
  W->>P: get_last_assistant_text
  W->>H: session.finished (excerpt)
  H-->>C: notice "Session … finished"
```

The reply comes back to the conversation that sent the message: the browser tab, or the Discord channel. A message that arrives during a turn waits in the queue, and its conversation gets its position.

### The link between hub and workstation

Every message that is not part of the handshake (`hub.challenge`, `hub.pending`, `hub.welcome`, `worker.hello`, `link.ack`) goes through a durable queue on the sending side ([`link.ts`](packages/protocol/src/link.ts)): written to SQLite with the next sequence number of that direction, sent if the peer is connected, kept until the peer acknowledges it. The receiver handles a message, records its sequence number, then sends `link.ack`; a number at or below the last one recorded is acknowledged again and not handled. The handshake carries the last number each side recorded (`lastReceived` in `worker.hello` and `hub.welcome`), so each side drops what the other already has and resends the rest, in order. Hub → workstation queues are keyed by the workstation's key, so a queue outlives a rename.

A queue holds at most 1000 messages. When the hub's queue to a workstation is full, the registry refuses to create or message its sessions; when the worker's is full, the event is dropped and logged as an error. Each side watches its queues: one reaching 80% of the limit, one full, and one back at 50% or less each log a single warning, not one per message. The hub sends it as a notice to every conversation, the worker logs it. A session's activity is the one stream that adapts to the queue: the worker queues it only while connected and while fewer than 100 messages wait, so a workstation that cannot reach the hub adds at most one activity message per session. Since a resent command can arrive after it was handled, commands are idempotent where it matters: a `session.create` for a session the worker already has does nothing.

On SIGTERM the worker drains: it refuses new sessions and messages, waits up to `PI_LOT_DRAIN_TIMEOUT` seconds for running turns to settle, reports the ones still running as interrupted, then stops.

### A session result

When a session settles, the worker sends its last assistant message, truncated, and the session's cost from Pi's session stats as `session.finished`. The hub's code updates the registry and tells the conversation the owner last wrote from in one line, without the LLM. The registry keeps the excerpt as the session's last result, which browsers get with the session list. For the LLM, the excerpt waits for the next turn, wrapped in an `<untrusted>` envelope whose markup is escaped, so text in the excerpt cannot close it or forge the state block.

### A session's activity

```mermaid
sequenceDiagram
  participant P as pi --mode rpc
  participant W as worker
  participant H as hub
  participant B as browser on Live
  B->>H: session.follow (session id)
  H-->>B: activity, reset: what the hub holds
  P-->>W: tool_execution_start/end, message_end, agent_settled
  W->>P: get_session_stats
  W->>H: session.activity (batch, at most one a second)
  H-->>B: activity: the batch, the context, the turn
```

A browser follows the session Live shows, and nothing when it shows another screen. The page merges each batch the way the hub does: a tool call's end replaces its start, and past 200 events the oldest go, counted as earlier events.

## State and persistence

The hub's SQLite file, under its state directory, holds the passkeys, web sessions, workstations, the sessions the registry knows (workstation, directory, label, status, cost, last result), the terminal tokens' hashes, one link queue per workstation, the Discord thread of each session, all of it survives a restart. With a provider that runs Claude Code, such as pi-claude-bridge, the agent's conversation is on disk too: Claude Code's transcripts under `claude-code/projects/` in the state directory, removed at the next start, and, under `~/.pi/agent/claude-bridge/sessions/`, the bridge's state file per session, which holds Claude Code's session id, message hashes and the directory rather than the conversation, never removed by the hub. The agent's conversation, the turn queue, the pending results, the sessions' activity with their turn marks and the conversations with their channels are in memory. After a restart the registry has every session back, and each workstation's next `worker.hello` brings their current status.

Each worker keeps a SQLite file in its state directory: its sessions (id, directory, label, read-only, status) and its link queue to the hub. A worker that restarts brings its sessions back dormant, with no process; the next message to one starts Pi again with the same `--session-id` in the same directory, which reopens its transcript. A session that was mid-turn is reported `session.interrupted`. Worktrees stay on disk after their session ends.

## Design decisions

- **A passkey, and a public URL with a host name.** The owner signs in with a passkey: nothing to remember or to leak, and phishing-resistant, since the browser binds each passkey to the hub's host name. That binding is why the hub needs `PI_LOT_PUBLIC_URL` and why it refuses an IP address there: WebAuthn takes a domain as relying party, `localhost` included. A passkey also needs a secure context, so a hub reached by any name other than `localhost` is served over `https`. Getting back in without a passkey takes the hub's machine: deleting its database there, never a request over the network.
- **A key per workstation, approved by the owner.** No secret travels or sits on the hub: the hub stores public keys only, and a stolen hub database admits nobody. The name and role come from the hub's record, so a worker cannot rename itself into another workstation's place. The code the user compares is 40 bits of the key's hash: enough that an attacker cannot grind a key matching the code of a request the user is expecting while it waits.
- **Workers connect out.** No workstation opens a port, and the network only has to reach the hub. The cost is that the hub has no way to reach a workstation whose worker is down.
- **Channels are adapters inside the hub process.** An adapter translates and holds no logic: which conversation gets a reply or a notice is decided once, in `hub.ts`, for every channel. Running the adapters in-process lets a Discord message reach the same hub methods as a browser's, with no second credential for a bridge to hold. Discord is reached through its gateway, an outbound WebSocket, so it needs no public address either. [ADR 0001](docs/adr/0001-reach-the-hub-from-discord-through-a-bot-adapter.md) records the choice.
- **Development can run without authentication, on the loopback only.** A passkey and a token per terminal are a chore for an instance that lives an afternoon, so `--dev-no-auth` drops both, and the hub then accepts its owner from anything that reaches it. That is why the configuration refuses the option unless the hub listens on a loopback address and is opened at `http://localhost` or `http://127.0.0.1`: what is left to keep out are the pages open in the browser, which the `Origin` check refuses, a page whose name is rebound to `127.0.0.1`, which the `Host` check refuses, and a page that frames the hub's to lure clicks, which the web interface refuses by rendering nothing when framed, since Bun serves the bundled page without a header that would forbid framing. It also takes a state directory other than the default, so a `PI_LOT_DEV_NO_AUTH` left exported never opens the owner's real hub. Workstations still pair by approval, since that check is the owner's look at a key, not a credential.
- **A terminal holds a token the owner creates in the browser, and talks to the hub and its sessions.** A shell has no WebAuthn authenticator, so the terminal carries a bearer secret, which a passkey gates: creating one takes a fresh confirmation, the hub stores its hash only, and revoking it disconnects at once. The token travels in a header, because URLs land in proxy and server logs; a browser cannot set that header on a WebSocket, so no page can open `/terminal` with it. What a token may do is kept small because it sits on a workstation's disk: anything that enrols a workstation or changes a credential needs the passkey, and the server allows a terminal's inputs by name, so an input added later is refused to it until it is listed. Its messages mark the turns they start, so the owner tells them from their own. [ADR 0003](docs/adr/0003-reach-the-hub-from-a-terminal-with-a-token-issued-from-the-web.md) records the choice.
- **The Discord owner is one user id, and everyone else gets silence.** A bot sees every message in the channels it reads; answering a stranger, even with a refusal, tells them the bot is live and whose it is. The bot answers in direct messages, and in a server channel only when the configuration lists it: in any other channel, its replies (session results, directories) would show to everyone on the server. The bot token is read from the environment only: a flag would put it in the process list, which every user of the machine can read, and the hub never logs it.
- **Pi runs as a subprocess, not in the worker's process.** A crash takes down one session, never the worker, and the worker drives the same `pi` binary the user runs by hand. The worker speaks Pi's RPC protocol itself because the SDK's `RpcClient` starts `node` on a script path, which a compiled `pi` binary does not have.
- **The hub's LLM has no general-purpose tools.** It routes; it never reads a file or a page. Everything it learns about work comes through a truncated excerpt marked untrusted, which keeps a prompt injected into a repository from reaching the hub with the hub's own authority.
- **A provider extension gives the hub a model, never a capability.** Loading a Pi extension for its provider lets the hub run on a model Pi does not ship, a Claude subscription through pi-claude-bridge among them. An event handler can rewrite the prompt, the context or a tool call, and its event's name does not say whether it does, so the hub connects none rather than trusting some by name; the cost is that an extension relying on its handlers loses what they do. The module still runs in the hub's process with the hub's rights: it is trusted code, like a dependency.
- **Sessions get worktrees, not the user's checkout.** Two sessions on one repository never share a working tree, and the user's own checkout and branch are never touched. A worktree isolates the repository only: databases, ports, cluster contexts and credentials stay shared with the rest of the workstation.
- **Both sides check the directory.** The registry refuses a directory outside a workstation's allowed list, and the worker checks again after resolving symlinks: a compromised or confused hub cannot make a worker run outside the directories its own configuration allows.
- **Bun runs the TypeScript directly.** No build step: each package exports its sources, and the hub bundles the web client when it serves it.

## Invariants and constraints

- The hub agent's active tools are exactly `create_session`, `send_to_session` and `abort_session`.
- An extension the hub loads registers providers only, and none of its event handlers is connected.
- A terminal's input reaches the hub only as `message`, `session.follow` or `session.send`; every other input from `/terminal` is refused by the server's code.
- A channel adapter passes on the owner's messages and clicks only, and answers nobody else.
- A worker never starts a session outside its allowed directories, whatever the hub sends.
- A writing session in a git repository runs in its own worktree, never in the directory the hub named.
- A session's activity reaches the browsers that follow the session, as text, and never the hub's LLM.
- The worker's own git commands run no program a repository's config names (hook, fsmonitor, clean, smudge or process filter), since a session can edit that config.
- Every message crossing a WebSocket is validated against its schema before it is acted on.
- A worker connection is acted on only after its hello is signed for that connection's challenge by a key the owner approved.
- The Pi version is the same for the hub's SDK and the workers' `pi`: Pi's RPC protocol changes between releases. Workers report theirs in `worker.hello`. The reference is the installed `@earendil-works/pi-coding-agent` version, read by [`pinnedPiVersion`](packages/protocol/src/pi.ts). A worker logs a warning at start when `pi --version` differs. The hub logs one, tells the browsers with a notice, and marks the workstation in the list when a connecting worker reports another version.

## Limitations

- The hub's conversation with its LLM and its turn queue are lost when the hub restarts.
- The hub keeps no record of the conversation: a page that reloads or connects later starts with an empty chat.
- The owner has one passkey and no recovery: once it is lost, the way back in is deleting the hub's database, which forgets the enrolled workstations and the terminal tokens too.
- A workstation whose queue is full stops accepting new sessions until the hub catches up.
- Nothing gates what a session runs: it acts as the worker's user, reads what that user reads, credentials included, and writes, pushes or deletes wherever that user may. `--allowed-dirs` bounds the directory a session starts in, not what its commands reach; a writing session's worktree keeps the owner's checkout out of its way, nothing more.
- Discord keeps every message the bot sends there, session excerpts included, outside pi-lot's control.
- Anyone who reads a terminal token talks to the hub, which starts sessions for them, and follows and messages the owner's sessions until the token is revoked; the hub cannot tell a copied token from its terminal.
- The terminal client does not reconnect after the hub restarts or the connection drops.
- The hub reads no attachment: voice messages, images and files sent on Discord get a notice and no answer.
- A Discord session thread is remembered in memory only: after a hub restart, a message in an old thread is a message to the hub, not to its session.
- The hub serves plain HTTP; exposing it beyond `localhost` takes a reverse proxy that terminates TLS, which pi-lot does not ship; the README lists what it must forward.
- Worktrees are never removed by pi-lot.
- pi-claude-bridge's event handlers are not connected in the hub, so the bridge does not learn of a compaction Pi makes in the middle of a turn.
- That Claude Code runs no tool of its own under the hub is checked against pi-claude-bridge 0.13.0, which starts it with none. The hub's deny rules list the built-in tool names Claude Code 2.1.321 publishes, which Claude Code says is not every tool it has, and none it adds later.
- A session's activity is in the hub's memory: after a restart, Live shows a session's events from its next batch on. Events a worker holds while the hub is unreachable are lost if the worker restarts too; Pi's transcript still has them.
- A search matches whole words, accents folded, and ranks by BM25: it finds no misspelling, no synonym and no part of a word.
