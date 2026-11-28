# Architecture

## Overview

pi-lot is a hub that a user talks to from a chat, and a worker service on each workstation that runs Pi sessions for it. The hub decides where a message goes; the workers run the work. Workers connect out to the hub, and so does its Discord bot, so the hub is the only component that listens on the network.

```mermaid
flowchart LR
  browser["web client<br/>packages/web"]
  discordapi["Discord"]
  subgraph hubproc["hub process (packages/hub)"]
    server["server.ts<br/>+ channels/web.ts"]
    discord["channels/discord.ts"]
    hub["hub.ts<br/>turn queue"]
    agent["agent.ts<br/>Pi SDK session"]
    registry["registry.ts"]
  end
  subgraph ws1["workstation"]
    worker["worker<br/>packages/worker"]
    approvals["approvals.ts<br/>127.0.0.1 endpoint"]
    pi["pi --mode rpc<br/>+ packages/extension"]
  end
  browser -->|"WebSocket /client, JSON"| server
  discord -->|"gateway WebSocket + HTTP API, outbound"| discordapi
  server -->|"channel.ts contract"| hub
  discord -->|"channel.ts contract"| hub
  hub -->|"prompt with state"| agent
  agent -->|"create_session, send_to_session, abort_session"| registry
  worker -->|"WebSocket /worker, outbound, signed challenge"| server
  registry -->|"session.create, .send, .abort"| worker
  hub -->|"approval.answer, approval.revoke, from the owner on a channel"| worker
  worker -->|"JSONL over stdin/stdout"| pi
  pi -->|"every tool call, HTTP + session token"| approvals
```

## Components

### `packages/protocol`

The messages exchanged between hub and worker, and between the web client and the hub, as zod schemas. Every hub ↔ worker message is an envelope carrying the protocol version, an id and a per-connection sequence number. A message with another version, an unknown type or a body that fails its schema is rejected at parse time, on both sides.

Hub → worker commands: `hub.challenge`, `hub.pending`, `hub.welcome`, `link.ack`, `session.create`, `session.send`, `session.abort`, `approval.answer`, `approval.revoke`. Worker → hub events: `worker.hello`, `link.ack`, `link.status`, `session.started`, `session.activity`, `session.finished`, `session.interrupted`, `session.error`, `approval.requested`, `approval.resolved`, `approval.grants`.

Web client → hub: `message`, `approval.answer`, `approval.revoke`, `workstation.decide`, `session.send`, `session.abort`, `session.follow`. Hub → web client: `reply`, `notice`, `queued`, `error`, `approval`, `approval.resolved`, `workstations`, `sessions`, `budget`, `history`, `activity`.

### `packages/hub`

One process, holding everything the hub knows in memory.

- [`server.ts`](packages/hub/src/server.ts) serves the web client, the `/auth/*` routes, and two WebSocket endpoints. `/worker` sends each new connection a random challenge and admits it as the workstation its key was approved as (see `workstations.ts`); `/client` accepts one only from the hub's public origin and with a signed-in session cookie, and makes it a web conversation ([`channels/web.ts`](packages/hub/src/channels/web.ts)). Every `POST` must come from the public origin too. A browser's `session.send` (with its delivery, steer or follow-up) and `session.abort` go straight to the registry, past the LLM, as its approval answers, grant revocations and workstation decisions do. A second worker connection under a name already connected replaces the first.
- [`auth.ts`](packages/hub/src/auth.ts) signs the owner in with a passkey (WebAuthn, through SimpleWebAuthn). While no passkey is registered, the hub holds a one-time setup token and prints a link carrying it in the URL fragment; that link registers the first passkey, and the token is gone after it. A recovery token, which only `hub.sock` hands out, works the same way while passkeys exist: it lasts fifteen minutes, a newer one replaces it, and the passkey it registers joins the others while every web session ends. Every sign-in is a passkey assertion with user verification, against a challenge that is used once and lives five minutes; anyone can ask for one, so at most 32 sign-in challenges wait at once and a new one drops the oldest. A sign-in opens a session: a random token in an `HttpOnly`, `SameSite=Strict` cookie, `Secure` when the public URL is `https`, stored hashed with a 30-day expiry and the passkey that opened it. A session adds or removes a passkey only within five minutes of a fresh assertion (`/auth/confirm`), so a stolen cookie alone cannot plant a passkey that outlives it; the last passkey cannot be removed, and removing one ends the sessions it opened. When sessions end, by a sign-out, a recovery or a removed passkey, the server closes their WebSocket connections.
- [`workstations.ts`](packages/hub/src/workstations.ts) decides which keys may connect. A worker answers the challenge with its Ed25519 public key and a signature over the challenge and its name. A valid signature from an unknown key becomes a pending request, shown in the browser with an eight-character code derived from the key, and its connection is held open; approving it lets that connection in at once, under the name and role stored with the key. A rejected or revoked key is refused at every later connection. At most ten requests wait at once.
- [`store.ts`](packages/hub/src/store.ts) is the hub's SQLite file in its state directory: the passkeys (public key, signature counter, when added and last used), the web sessions (with the passkey that opened each), the workstations (public key, name, code, role, status), the spend as dated deltas, the conversation, the sessions' results and the Discord thread of each session.
- The conversation is the `messages` table of that file: one row per message of the owner, reply of the hub or notice the hub raised itself, with the time, its kind (`user`, `reply`, `notice`) and the channel it came from (`null` for a notice). Rows are appended, and removed only by the archive's retention. `Store` reads it back through `recent(limit)`, the last entries oldest first, and `between(from, to)`, a time range in milliseconds; `hub.ts` sends the last 200 entries as one `history` output to each live conversation when it connects, and the web client replaces its chat with them. An error shown to the owner and a notice that answers a command (`/reload`) are not kept.
- [`archive.ts`](packages/hub/src/archive.ts) is the full-text archive over that conversation and over the sessions' results, which `hub.ts` appends to the `results` table as they arrive (session, workstation, kind: `finished`, `interrupted` or `error`, and the text). Each table has an FTS5 index, external-content and kept in step by triggers, with accents folded. A search quotes every word of the query, so no character the LLM sends is FTS5 syntax and every word must match; it returns the best matches by BM25, at most 20, each a snippet of up to 48 tokens around the words, cut at 800 characters and 6,000 in all, counted once escaped. The owner's messages come back as written; the hub's replies and notices and the sessions' results come back wrapped as untrusted. The retention, `archive.retentionDays` of `hub.yaml` (90 days by default), is applied by code: rows older than it are deleted, with their index entries, at start-up, every hour and on `/reload`.
- [`registry.ts`](packages/hub/src/registry.ts) holds the connected workstations, the directories each allows, and the sessions with their status. It is the only code that sends commands to workers, and it refuses a session on an unknown or offline workstation, or in a directory the workstation does not allow.
- [`settings.ts`](packages/hub/src/settings.ts) reads `hub.yaml` and the rules of the memory directory, at start-up and on `/reload`. `hub.yaml` declares the projects (name, description, keywords, repository, directory, preferred workstations, base branch, offline rule), the time zone, the daily budget, the session limits, the quiet hours, the archive's retention and the rotation of the hub's session, checked by a zod schema that refuses unknown keys; the agent's system prompt is `RULES.md`, or the built-in prompt of `agent.ts` when the file is absent, followed by the rules the owner accepted, `RULES.accepted.md`.
- [`budget.ts`](packages/hub/src/budget.ts) holds the limits `hub.yaml` declares: a daily budget, session limits (starting or running sessions per workstation and in total) and quiet hours, the budget and the quiet hours read in the one time zone the file names. The registry reports what a session adds to its cumulative cost as a delta, and the budget stores each delta with its time; the day's spend is the sum of those of the current local day, so a day starts from zero at local midnight. It answers whether quiet hours are on, and gives the reason a session may not start once the day's spend reaches the budget.
- [`status.ts`](packages/hub/src/status.ts) builds the report `pi-lot-hub status` prints (workstations with their queue sizes, sessions, the approvals waiting without their command, the limits and the day's spend) and serves it on `hub.sock`, a Unix socket in the state directory made 0600 inside a 0700 directory, so the operating system decides who may ask and no network port is involved. The same socket gives the recovery link that `pi-lot-hub recover` prints ([`recovery.ts`](packages/hub/src/recovery.ts)). A stale socket from a crash is replaced at start, and the socket is removed on shutdown.
- [`memory.ts`](packages/hub/src/memory.ts) is the hub's durable memory: a git repository, the memory directory, that it creates when missing. It holds the owner's `RULES.md`, the rules the owner accepted (`RULES.accepted.md`), the hub's own note (`notes/hub.md`) and one note per project (`notes/projects/<project>.md`). Each change the hub makes is a commit of its own; before it, and at start-up and on `/reload`, the owner's edits to those files and to `hub.yaml` (when it lives there) become a commit `record the owner's changes`, and no other path of the directory is ever added. Changes run one at a time, so tool calls the agent runs in parallel never share a commit or the index. Git runs with the hub's identity, on the directory's own `.git` named explicitly (never a repository above it), without the global and system configuration, with hooks, fsmonitor, filter drivers and commit signing turned off, literal pathspecs, and a five-second timeout. A repository git cannot use at start-up is logged and the hub starts: notes still read, and each write returns git's error. A note is at most 16,000 characters. Each turn's prompt gets the hub's note and the notes of the projects the message names (by name or keyword), each cut at 2,000 characters and 6,000 in all, counted once escaped, wrapped as untrusted. It also holds the rules the LLM proposes, at most five waiting and 400 characters each, in memory, under a random id: a rule reaches `RULES.accepted.md` only through `accept`, which `hub.ts` calls on the owner's command.
- [`routing.ts`](packages/hub/src/routing.ts) resolves where the agent's tools act. A session started for a project runs in the project's directory, on its first online preferred workstation (only the first under `offline: refuse`), cut from its base branch. It also holds the workstation the user designated for the current turn, and refuses a tool call aimed at any other. It refuses `create_session` once the day's budget is spent, or once the workstation or all workstations hold as many starting or running sessions as the limits allow, by code, with a reason the LLM reads in the tool result.
- [`agent.ts`](packages/hub/src/agent.ts) is the hub's LLM: a Pi SDK session kept in memory, which it can replace with a new one between turns, with an empty resource loader (no extensions, skills, prompt templates or context files) and seven tools of its own: `create_session`, `send_to_session` and `abort_session`, answered by the router and the registry; `read_note` and `write_note`, on its own note or a declared project's, and `propose_rule`, answered by the memory; `search_archive`, answered by the archive. A note it reads comes back wrapped as untrusted, and so does what a search returns of text the hub or a session wrote. It has no tool that reads files, runs commands, fetches pages, writes `RULES.md` or answers an approval. To replace its session it opens the new one first, so a failure leaves the current one in place, then asks the old one for a summary with its tools turned off, and disposes of it.
- [`handover.ts`](packages/hub/src/handover.ts) builds what a new hub session gets in its first message, inside a `<handover>` envelope: why the previous one ended, its summary, wrapped as untrusted and cut at 3,000 characters, and the newest of the last 20 entries of the conversation that fit in 6,000, oldest first, formatted as the archive's search formats them (the owner's messages as written, the hub's replies and notices wrapped as untrusted), all counted once escaped. The registry's state and the notes need no copy there: every turn's prompt carries them.
- [`channel.ts`](packages/hub/src/channel.ts) is the contract every channel adapter meets. An adapter turns what the owner sends into a normalised message (channel, user, text, attachments) and passes only the owner's; the hub answers with neutral output (text with optional choices and files, notices, queue positions, errors, approvals and their outcome, and the session list for a live conversation) on a conversation, which declares what its channel can show: buttons, files, Markdown, a length limit, and whether it is live. `fitReply` brings a reply down to those capabilities: choices become a numbered list without buttons, files become their names, and a text over the limit is cut, attached whole where files are supported.
- [`channels/web.ts`](packages/hub/src/channels/web.ts) is the web adapter: each signed-in `/client` socket is a live conversation, its output the JSON the web client reads.
- [`channels/discord.ts`](packages/hub/src/channels/discord.ts) is the Discord adapter, over a gateway interface that [`channels/discord-js.ts`](packages/hub/src/channels/discord-js.ts) implements with discord.js. It listens to the owner in direct messages and in the server channels the configuration lists, and each such channel is a conversation; a thread takes the authorization of the channel it was started in, so the owner may write in one and nobody else is heard. A session started from a channel gets a thread of its own there (a direct message cannot hold threads, so a session started there has none): the adapter creates it in the channel's message order, `hub.ts` sends that session's notices and result to it instead of to the conversation last written from, and the owner's message in it goes to the session through `hub.sendToSession`, by code, never through the LLM. The thread-to-session link is kept in the hub's store: at startup the adapter restores each link and has `hub.resumeSession` route the session's output to its thread again, and a link whose session the hub no longer runs (ended, lost or unknown) is dropped then. When Discord refuses the thread, the session's output goes to the channel. Anyone else's message or click, and the owner's anywhere else, is ignored without a reply. Replies go back to the channel the message came from, one message at a time in the order the hub produced them, cut at 2000 characters with the full text attached. An approval is a message with the command in a code block and one button per answer. Each button's id carries the request id, the answer and the command hash, and a click from the owner hands them to `hub.ts` unchanged, as the web interface's answer is: a button left from an earlier request matches no pending hash and does nothing. The message is edited to show the outcome once the workstation settles it. An approval whose message, with room for that outcome, would pass Discord's limits shows no buttons and points to the web interface instead. A reply's choices are buttons, and clicking one sends its label as the owner's message. No message the bot sends parses mentions. Text the hub's code did not write is escaped: notices and approval fields show as written, and in the LLM's replies a masked link shows the address it points to. A Discord the hub cannot reach is logged and leaves the hub running for the web interface: the adapter retries the start with a delay that doubles from one second to five minutes, and `hub.ts` shows every live conversation a notice while Discord is down, and another when it is back. Once connected, discord.js reconnects a dropped gateway by itself.
- [`hub.ts`](packages/hub/src/hub.ts) runs one turn at a time. Each turn's prompt is built by code: the registry's state, the declared projects, the pending approvals (id, session, rule, never the command), which notes exist and the ids of the waiting rule proposals, then the notes the memory picks, the session results received since the last turn and the owner's answers to proposals, then the user's message. Four forms of message are read by its code, never by the LLM: `/reload`, which runs in the turn queue so no turn sees half of the old settings; `/new`, which replaces the agent's session, in the queue too; `/rule accept <id>` and `/rule reject <id>`, which also run in the queue, and on accept hand the agent its rules read again for the next turn (`/rule` alone shows every waiting proposal again); and `@<workstation>` at the start of a message, which names the workstation the router holds that turn to; an unknown workstation is answered without the LLM. The reply goes to the conversation the message came from; a notice goes to the conversation the owner last wrote from, or to all when there is none; a note the hub changed and a rule it proposes are notices, the proposal with its text in full. It sends every live conversation the list of sessions (workstation, directory, label, status, cost, last result, turn, context use) when it connects and after each change, one list per tick; a new turn or context use from a session's activity sends a list at most once a second. The hub holds the pending approvals, shows each in every live conversation and in the one the owner last wrote from, shows a conversation the ones it has not seen when the owner writes from it, and relays an answer from any conversation to the workstation after checking it names a pending request and its command hash. During quiet hours it holds its notices (finished sessions, queue alerts, channel status) in memory and delivers them in order once they end, checked by a timer and on `/reload`; approvals and their notice are never held, nor the notices of a note or a proposal, which come from a turn the owner started. It sends every live conversation the day's spend, the budget and whether quiet hours are on, when it connects and whenever they change. It reads no attachment: a message that carries one gets a notice saying so. It replaces the agent's session in its turn queue, so never during a turn: after `rotation.idleHours` without a message from the owner (only theirs count), checked by a timer every minute; after a turn that leaves the context at `rotation.contextPercent` of the model's window or more, before the next message; and on `/new`. A session that has not answered yet is never replaced. The hand-over goes into the next turn's prompt after the state and the notes, and a notice tells the owner; after a restart, the first turn gets a hand-over of the last exchanges, without a summary. Which conversation a session's notices go to is held by this code, not by the agent's session, so a rotation leaves it as it was.
- [`activity.ts`](packages/hub/src/activity.ts) keeps, in memory, what each session has been doing: its last 200 events, its changed files, its context use and its current or last turn. `hub.ts` sends a live conversation that follows a session (`session.follow`) a snapshot of it, then each batch the workstation reports, and nothing of it to the LLM. A session's turn and context use also go out with the session list, so every session row can show them.

### `packages/worker`

A service on each workstation. It connects to the hub, answers its challenge with `worker.hello` (name, public key, signature, allowed directories, Pi version, its sessions, its pending approval requests), and runs each session as its own `pi --mode rpc` subprocess.

- [`identity.ts`](packages/worker/src/identity.ts) holds the workstation's Ed25519 private key, created on first start in its state directory with mode 0600; it refuses a key file others can read. The signature payload and the code derivation are shared with the hub through `@pi-lot/protocol/identity`, kept out of the package index so the browser bundle never pulls `node:crypto`.
- [`connection.ts`](packages/worker/src/connection.ts) keeps the WebSocket to the hub open, reconnecting with exponential backoff. It acts on hub commands only after `hub.welcome`, and logs its code while the hub holds it pending.
- [`sessions.ts`](packages/worker/src/sessions.ts) checks every requested directory itself against its allowed directories, symlinks resolved, and launches Pi with project-local Pi files ignored, the interception extension loaded and the `pi` wrapper first on its `PATH`. A read-only session runs in place with the read tools (`read`, `grep`, `find`, `ls`); any other session in a git repository runs in a worktree of its own ([`worktrees.ts`](packages/worker/src/worktrees.ts)), on a branch `pi-lot/<session id>` cut from the requested base branch (`origin/<branch>`, else the local branch) or from `origin/HEAD`, under the worker's worktree directory, and records the commit the worktree starts from. It reports the last assistant message when Pi settles.
- [`activity.ts`](packages/worker/src/activity.ts) turns a session's Pi events into `session.activity` batches: each tool call when it starts and when it ends (the tool, its input on one line, the first lines of its output, whether it failed), each assistant message, the turn's start and end, the context use from `get_session_stats`, and, after a tool other than a read and when the turn settles, the files changed since the worktree's starting commit, with their line counts (`git diff --numstat` and the untracked files). Every text is truncated. A batch goes at most once a second per session. While the hub is unreachable or more than 100 messages wait in the queue, the batch stays in memory, holding the newest 100 events and counting the ones it drops.
- [`pi-wrapper.ts`](packages/worker/src/pi-wrapper.ts) writes the `pi` that every session finds first on its `PATH`, in `bin/` under the worker's state directory: a shell script that runs the real `pi`, resolved when the worker starts, with the interception extension and project-local Pi files ignored, then the caller's arguments. A Pi process the session starts by name, a sub-agent or `pi -p` from `bash`, inherits the session's approvals token and so asks the gate as that session.
- [`approvals.ts`](packages/worker/src/approvals.ts) listens on `127.0.0.1` for the extension's questions. Each session gets its own random token, passed to Pi in its environment. The endpoint evaluates the call against the policy ([`policy.ts`](packages/worker/src/policy.ts)), checks the grants already given, and otherwise emits `approval.requested` and holds the call until an `approval.answer` arrives from the hub, the session is aborted, or Pi exits. It takes questions, never answers.
- [`rpc.ts`](packages/worker/src/rpc.ts) drives one Pi subprocess over its JSONL protocol.

### `packages/extension`

A Pi extension the worker loads with `-e` into every session, and through the `pi` wrapper into every Pi process a session starts by name. On each `tool_call` it posts the tool name and input to the worker's approvals endpoint and blocks the call unless the answer is `allow`. An unreachable endpoint, a missing token or an unreadable answer blocks too. It holds no policy of its own, and it waits on the session's abort signal, so aborting the session ends the wait.

### `packages/web`

A React application, bundled and served by the hub. It first asks `/auth/state`, and shows the passkey registration, the recovery or the sign-in until the browser is signed in. Then it is built around following and unblocking sessions, with the conversation with the hub secondary:

- a header with the connection, the spend of the sessions the hub knows, the pending approvals and a **Chat** button with the unread count; on a desktop, a rail with **Needs you** (pending approvals and enrolments) above the workstation → session tree; on a phone, four tabs instead;
- the screens, one per address fragment: `#overview` (needs you, active sessions with the first line of their last event, machines, spend, the hub's replies), `#live/<session>` (the session's tool calls and assistant text as they come, its changed files, the turn's duration, its context use, **Steer** or **Follow-up**, **Abort**), `#approval/<request>`, `#workstations` (the workstations, their always grants, the passkeys, added and removed there, and the sessions), `#enrol/<code>`, `#reply/<n>`;
- the chat as a drawer on the right on a desktop, and as a full-screen sheet on a phone, as the approval is.

Statuses are a shape and a word, never a colour alone. What a session wrote (its tool calls and their output, its messages, its last result) only appears as text in a dashed frame labelled "session output · untrusted", or as file names and line counts in **Changes**. An approval is a separate sheet labelled "not session output": the exact command, the workstation, the session, the directory, the tool and the rule, the scopes the rule offers, then **Deny** and **Run once on …**. The sheet takes the focus when it opens; Esc denies, and Enter on the approve button does nothing. The address names the request on screen, so a request that settles shows its outcome instead of the next request taking its place under the cursor. An enrolment is the same kind of sheet, with the code to compare.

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

### An approval

```mermaid
sequenceDiagram
  participant P as pi + extension
  participant G as worker approvals.ts
  participant H as hub
  participant C as channel (web, Discord)
  P->>G: POST /decide (tool, input), session token
  G->>G: policy: push to a protected branch
  G->>H: approval.requested (command, cwd, rule, scopes, hash)
  H-->>C: approval sheet, or message with buttons
  C->>H: approval.answer (request id, hash, decision, scope)
  H->>H: request pending? hash matches?
  H->>G: approval.answer
  G->>G: hash matches? scope offered?
  G-->>P: allow, or block with the reason
  G->>H: approval.resolved
  H-->>C: remove the sheet, or show the outcome
```

The approval goes to every live conversation (each open browser tab) and to the conversation the owner last wrote from, or to every conversation when there is none; a conversation the owner writes from later is shown the pending approvals it has not seen. A Discord button carries the request id, the decision, the scope and the command hash, which the adapter passes unchanged to the same hub method a browser's answer reaches.

The answer is checked twice, by the hub and by the worker, against the request id and the SHA-256 of the session, tool, directory and command: an answer for a command that changed, or for a request already settled, does nothing. A request settles once. A sensitive rule only offers **Once**; otherwise **For this session** and **Always** record a grant for that rule that later calls match before asking. A session grant lives in the worker's memory and ends with its session; an always grant is kept in the worker's SQLite file, with the rule's description and the time it was given, and covers the rule on that workstation until revoked, unless the rule has since become sensitive.

The worker is the source of truth for its grants: it lists them in `worker.hello` and sends the whole list again in `approval.grants` whenever one is added, ends or is revoked. The hub keeps the last list per workstation and the browsers show it under **Machines**. A revocation takes the answer's path: from a signed-in browser to the hub, which checks the workstation reports that grant, then as `approval.revoke` through the workstation's queue, so it waits there while the workstation is offline. Revoking only hardens, so it needs no confirmation and the worker applies it at once: the rule's next match asks again.

### The link between hub and workstation

Every message that is not part of the handshake (`hub.challenge`, `hub.pending`, `hub.welcome`, `worker.hello`, `link.ack`) goes through a durable queue on the sending side ([`link.ts`](packages/protocol/src/link.ts)): written to SQLite with the next sequence number of that direction, sent if the peer is connected, kept until the peer acknowledges it. The receiver handles a message, records its sequence number, then sends `link.ack`; a number at or below the last one recorded is acknowledged again and not handled. The handshake carries the last number each side recorded (`lastReceived` in `worker.hello` and `hub.welcome`), so each side drops what the other already has and resends the rest, in order. Hub → workstation queues are keyed by the workstation's key, so a queue outlives a rename.

A queue holds at most 1000 messages. When the hub's queue to a workstation is full, the registry refuses to create or message its sessions; when the worker's is full, the event is dropped and logged as an error. The worker tells the hub, in `link.status` (a control message, never queued), how many of its events still wait for an acknowledgement, on each welcome and after each acknowledgement it receives. The hub sends the browsers both sizes for every approved workstation, its own queue to it (outbound) and the worker's (inbound, unknown while the workstation is offline), and the workstation list shows them. Each side watches its queues: one reaching 80% of the limit, one full, and one back at 50% or less each raise a single alert, not one per message. The hub sends it as a notice to every conversation, the worker logs it. A session's activity is the one stream that adapts to the queue: the worker queues it only while connected and while fewer than 100 messages wait, so a workstation that cannot reach the hub adds at most one activity message per session. Since a resent command can arrive after it was handled, commands are idempotent where it matters: a `session.create` for a session the worker already has does nothing.

On SIGTERM the worker drains: it refuses new sessions and messages, waits up to `PI_LOT_DRAIN_TIMEOUT` seconds for running turns to settle, reports the ones still running as interrupted, then stops.

### A session result

When a session settles, the worker sends its last assistant message, truncated, and the session's cost from Pi's session stats as `session.finished`. The hub's code updates the registry and tells the conversation the owner last wrote from in one line, without the LLM. The registry keeps the excerpt as the session's last result, which browsers get with the session list, and the archive keeps every result, for `search_archive`. For the LLM, the excerpt waits for the next turn, wrapped in an `<untrusted>` envelope whose markup is escaped, so text in the excerpt cannot close it or forge the state block.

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
  W->>W: git diff --numstat since the worktree's start
  W->>H: session.activity (batch, at most one a second)
  H-->>B: activity: the batch, the changes, the context, the turn
```

A browser follows the session Live shows, and nothing when it shows another screen. The page merges each batch the way the hub does: a tool call's end replaces its start, and past 200 events the oldest go, counted as earlier events.

## State and persistence

`hub.yaml` and `RULES.md` are the owner's files: the hub reads them, and commits them when they live in the memory directory, but never writes them. The hub writes `RULES.accepted.md` only to add a rule the owner accepted, and writes its notes freely; the memory directory's git history holds every version of all of them.

The hub's SQLite file, under its state directory, holds the passkeys, web sessions, workstations, the sessions the registry knows (workstation, directory, label, status, cost, last result), one link queue per workstation, the Discord thread of each session, and the conversation and the sessions' results for as long as the archive's retention; all of it survives a restart. The agent's conversation, the hand-over waiting for the next turn, the turn queue, the pending results, the pending approvals, the waiting rule proposals, the sessions' activity and the conversations with their channels are in memory. After a restart the registry has every session back, and each workstation's next `worker.hello` brings their current status and the approval requests it still holds, which the hub shows again; requests the hub still lists that the workstation no longer holds are dropped.

Each worker keeps a SQLite file in its state directory: its sessions (id, directory, label, read-only, status, the commit a worktree started from), its always grants and its link queue to the hub. A worker that restarts brings its sessions back dormant, with no process; the next message to one starts Pi again with the same `--session-id` in the same directory, which reopens its transcript. A session that was mid-turn is reported `session.interrupted`. The file also holds the always grants, which survive a restart; pending approvals and session grants stay in memory, and a restart interrupts the first and forgets the second. Worktrees stay on disk after their session ends.

## Design decisions

- **A passkey, and a public URL with a host name.** The owner signs in with a passkey: nothing to remember or to leak, and phishing-resistant, since the browser binds each passkey to the hub's host name. That binding is why the hub needs `PI_LOT_PUBLIC_URL` and why it refuses an IP address there: WebAuthn takes a domain as relying party, `localhost` included. A passkey also needs a secure context, so a hub reached by any name other than `localhost` is served over `https`. Getting back in without a passkey takes the hub's machine: a recovery link only comes from its local socket, never from a request over the network.
- **A key per workstation, approved by the owner.** No secret travels or sits on the hub: the hub stores public keys only, and a stolen hub database admits nobody. The name and role come from the hub's record, so a worker cannot rename itself into another workstation's place. The code the user compares is 40 bits of the key's hash: enough that an attacker cannot grind a key matching the code of a request the user is expecting while it waits.
- **Workers connect out.** No workstation opens a port, and the network only has to reach the hub. The cost is that the hub has no way to reach a workstation whose worker is down.
- **Channels are adapters inside the hub process.** An adapter translates and holds no logic: which conversation gets a reply, a notice or an approval is decided once, in `hub.ts`, for every channel. Running the adapters in-process lets a Discord click call the same approval method as a browser, with no second credential for a bridge to hold. Discord is reached through its gateway, an outbound WebSocket, so it needs no public address either. [ADR 0001](docs/adr/0001-reach-the-hub-from-discord-through-a-bot-adapter.md) records the choice.
- **The Discord owner is one user id, and everyone else gets silence.** A bot sees every message in the channels it reads; answering a stranger, even with a refusal, tells them the bot is live and whose it is. The bot answers in direct messages, and in a server channel only when the configuration lists it: in any other channel, its replies and approvals (commands, directories) would show to everyone on the server. The bot token is read from the environment only: a flag would put it in the process list, which every user of the machine can read, and the hub never logs it.
- **A live conversation gets every approval; another gets those raised while it was the last one written from.** The web interface is where the owner looks to see what waits, so every tab shows every pending approval. A Discord channel is a chat: posting each approval in every channel the owner ever wrote in would bury the conversation.
- **Pi runs as a subprocess, not in the worker's process.** A crash takes down one session, never the worker, and the worker drives the same `pi` binary the user runs by hand. The worker speaks Pi's RPC protocol itself because the SDK's `RpcClient` starts `node` on a script path, which a compiled `pi` binary does not have.
- **The hub's LLM has no general-purpose tools.** It routes; it never reads a file or a page. Everything it learns about work comes through a truncated excerpt marked untrusted, which keeps a prompt injected into a repository from reaching the hub with the hub's own authority.
- **A `pi` wrapper first on the session's `PATH`, not a Pi settings file.** Pi loads an extension given with `-e` even under `--no-extensions`, while one listed in a settings file is skipped by that flag, and only read from an agent directory the session could move with `--agent-dir` or `PI_CODING_AGENT_DIR`; pointing every session at an agent directory of the worker's would also separate its credentials and transcripts from the user's own. The wrapper leaves the user's Pi configuration untouched. A child that drops the approvals variables still loads the extension, which then blocks every tool call.
- **The policy lives in the worker, not in the extension.** The extension forwards every tool call and the worker decides, so the rules and the grants sit in one process the session cannot edit, and a session that tampers with its extension can only lose the ability to run tools.
- **Sessions get worktrees, not the user's checkout.** Two sessions on one repository never share a working tree, and the user's own checkout and branch are never touched. A worktree isolates the repository only: databases, ports, cluster contexts and credentials stay shared with the rest of the workstation.
- **Both sides check the directory.** The registry refuses a directory outside a workstation's allowed list, and the worker checks again after resolving symlinks: a compromised or confused hub cannot make a worker run outside the directories its own configuration allows.
- **Notes and rules in a git repository of their own.** A note is reloaded into every later turn, so a note an injected prompt got written would keep speaking to the hub: each change is a commit and a one-line notice, so the owner sees it and can revert it. The repository is apart from pi-lot's, because it holds personal data and changes with use, not with releases. The hub's commits run unattended, so the owner's global git configuration stays out: a global `commit.gpgsign` would wait on a pinentry nobody answers, and a global hooks path would run on every note.
- **Notes are untrusted, rules are the owner's.** What the LLM writes into a note can carry text a session wrote, so notes reach the LLM wrapped as untrusted, cut to a bounded size, and never become its system prompt. A rule does, so only the owner adds one: the LLM proposes, the proposal shows word for word, and `/rule accept <id>` is read by code like `/reload`, from the owner's own message: no tool, session result or note can produce it. A proposal is at most 400 characters so that its notice fits one Discord message whole even when every character is escaped and every line quoted: no part of what the owner accepts can hide past a cut. Accepted rules go to a file of their own rather than into `RULES.md`: without `RULES.md`, they follow the built-in prompt, which keeps changing with pi-lot instead of being frozen into a copy, and `RULES.md` stays the owner's text.
- **A searchable archive with a retention the code enforces.** The conversation and the results hold personal data and text sessions wrote, so they are kept for a bounded time the owner sets, and deleted by code rather than by a prompt asking the LLM to forget. FTS5 ships with the SQLite the hub already uses, so the search needs no other component. A match comes back as a snippet within a fixed size, and text a model wrote stays wrapped as untrusted, as a session's result is: searching the archive gives a prompt injected into a result no more authority than it had when it arrived.
- **The hub's session is replaced, not compacted.** Each turn sends the whole session to the model, so it costs more and drifts as it grows; Pi's compaction would stack summaries on summaries. A new session starts from what the code keeps for good, the state and the notes, with a hand-over the code builds and bounds; Pi's compaction only serves a context that crosses the threshold in the middle of a turn. The summary is the one part a model writes: it is asked of the old session with its tools off, so writing it cannot act, and it reaches the new session wrapped as untrusted, since the old one read session results. Only the owner's messages count as activity: a busy workstation does not keep a stale session alive.
- **A designated workstation is read by code.** `@<workstation>` is a fixed syntax the hub parses before the LLM sees the message, and the router refuses any other workstation for that turn: the user's explicit choice does not depend on the model reading it right, nor on text a session wrote.
- **Bun runs the TypeScript directly.** No build step: each package exports its sources, and the hub bundles the web client when it serves it.

## Invariants and constraints

- The hub agent's active tools are exactly `create_session`, `send_to_session`, `abort_session`, `read_note`, `write_note`, `propose_rule` and `search_archive`; none answers an approval or writes `RULES.md`.
- The hub never writes `RULES.md`; `RULES.accepted.md` changes through the hub only on the owner's `/rule accept <id>`, read by code; every change the hub makes in the memory directory is a commit.
- A message designated with `@<workstation>` starts and messages sessions on that workstation only: the router enforces it, whatever the LLM asks for.
- An approval answer only comes from the owner through a channel adapter (a signed-in browser on `/client`, or the configured Discord user's button click), and only reaches a worker when it names a pending request with its command hash.
- A grant is only revoked by the owner from a signed-in browser, never by the hub's LLM, and a revocation only ever removes a grant.
- A channel adapter passes on the owner's messages and clicks only, and answers nobody else.
- Every session the worker starts loads the interception extension, and a tool call it cannot clear with the worker is blocked.
- A `pi` a session runs by name loads the interception extension, and its approval requests belong to that session.
- A worker never starts a session outside its allowed directories, whatever the hub sends.
- A writing session in a git repository runs in its own worktree, never in the directory the hub named.
- A session's activity reaches the browsers that follow the session, as text, and never the hub's LLM.
- The worker's own git commands run no program a repository's config names (hook, fsmonitor, clean, smudge or process filter), since a session edits that config without an approval; counting a changed file reads a regular file only, never through a symbolic link.
- Every message crossing a WebSocket is validated against its schema before it is acted on.
- A worker connection is acted on only after its hello is signed for that connection's challenge by a key the owner approved.
- The Pi version is the same for the hub's SDK and the workers' `pi`: Pi's RPC protocol changes between releases. Workers report theirs in `worker.hello`. The reference is the installed `@earendil-works/pi-coding-agent` version, read by [`pinnedPiVersion`](packages/protocol/src/pi.ts). A worker logs a warning at start when `pi --version` differs. The hub logs one, tells the browsers with a notice, and marks the workstation in the list when a connecting worker reports another version.

## Limitations

- The hub's conversation with its LLM and its turn queue are lost when the hub restarts.
- A workstation whose queue is full stops accepting new sessions until the hub catches up.
- The only rule asks before a push to `main` or `master`, and it reads the shell text of `bash` calls: `sh -c`, a script written then run, or an alias get past it. It guards against a mistake, not against a session set on escaping it.
- Sessions run as the worker's user and can read what that user reads, credentials included.
- A signed-in browser answers approvals with its session: an approval asks for no passkey of its own. On Discord, whoever controls the owner's Discord account answers them.
- Discord keeps every message the bot sends there, session excerpts included, outside pi-lot's control.
- The hub reads no attachment: voice messages, images and files sent on Discord get a notice and no answer.
- A Discord session thread is remembered in memory only: after a hub restart, a message in an old thread is a message to the hub, not to its session.
- A Discord approval shown before a hub restart keeps its buttons; clicking one answers that the approval is no longer pending, or applies it when the workstation still holds that very request.
- The hub serves plain HTTP; exposing it beyond `localhost` takes a reverse proxy that terminates TLS ([`deploy/Caddyfile`](deploy/Caddyfile), described in the README).
- A Pi process a session starts without going through the wrapper does not load the extension: the real binary run by its absolute path, through `npx` or `bunx`, under a `PATH` that leaves out the wrapper's directory or puts another `pi` before it (Pi itself puts its agent directory's `bin/` first in `bash`), or after the session edits the wrapper, which its user can write.
- Worktrees are never removed by pi-lot.
- A session's activity is in the hub's memory: after a restart, Live shows a session's events from its next batch on. Events a worker holds while the hub is unreachable are lost if the worker restarts too; Pi's transcript still has them.
- Changes are counted for a writing session in a git repository only: a session outside one, or a read-only one, reports none.
- A project has one directory, the same path on each of its workstations.
- Rule proposals waiting for the owner are lost when the hub restarts.
- A search matches whole words, accents folded, and ranks by BM25: it finds no misspelling, no synonym and no part of a word.
- The archive's retention covers the conversation and the results; the registry keeps each session's last result for as long as it knows the session.
- The notes the hub shows its LLM are its own and those of the projects a message names; a note on a project the message does not name is only read through `read_note`.
