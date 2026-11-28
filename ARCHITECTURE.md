# Architecture

## Overview

pi-lot is a hub that a user talks to from a chat, and a worker service on each workstation that runs Pi sessions for it. The hub decides where a message goes; the workers run the work. Workers connect out to the hub, so the hub is the only component that listens on the network.

```mermaid
flowchart LR
  browser["web client<br/>packages/web"]
  subgraph hubproc["hub process (packages/hub)"]
    server["server.ts"]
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
  server --> hub
  hub -->|"prompt with state"| agent
  agent -->|"create_session, send_to_session, abort_session"| registry
  worker -->|"WebSocket /worker, outbound, signed challenge"| server
  registry -->|"session.create, .send, .abort"| worker
  hub -->|"approval.answer, from the browser only"| worker
  worker -->|"JSONL over stdin/stdout"| pi
  pi -->|"every tool call, HTTP + session token"| approvals
```

## Components

### `packages/protocol`

The messages exchanged between hub and worker, and between the web client and the hub, as zod schemas. Every hub ↔ worker message is an envelope carrying the protocol version, an id and a per-connection sequence number. A message with another version, an unknown type or a body that fails its schema is rejected at parse time, on both sides.

Hub → worker commands: `hub.challenge`, `hub.pending`, `hub.welcome`, `session.create`, `session.send`, `session.abort`, `approval.answer`. Worker → hub events: `worker.hello`, `session.started`, `session.finished`, `session.error`, `approval.requested`, `approval.resolved`.

### `packages/hub`

One process, holding everything the hub knows in memory.

- [`server.ts`](packages/hub/src/server.ts) serves the web client, the `/auth/*` routes, and two WebSocket endpoints. `/worker` sends each new connection a random challenge and admits it as the workstation its key was approved as (see `workstations.ts`); `/client` accepts one only from the hub's public origin and with a signed-in session cookie. Every `POST` must come from the public origin too. A second worker connection under a name already connected replaces the first.
- [`auth.ts`](packages/hub/src/auth.ts) signs the owner in with a passkey (WebAuthn, through SimpleWebAuthn). While no passkey is registered, the hub holds a one-time setup token and prints a link carrying it in the URL fragment; that link registers the first passkey, and the token is gone after it. Every sign-in after that is a passkey assertion with user verification, against a challenge that is used once and lives five minutes. A sign-in opens a session: a random token in an `HttpOnly`, `SameSite=Strict` cookie, `Secure` when the public URL is `https`, stored hashed with a 30-day expiry.
- [`workstations.ts`](packages/hub/src/workstations.ts) decides which keys may connect. A worker answers the challenge with its Ed25519 public key and a signature over the challenge and its name. A valid signature from an unknown key becomes a pending request, shown in the browser with an eight-character code derived from the key, and its connection is held open; approving it lets that connection in at once, under the name and role stored with the key. A rejected or revoked key is refused at every later connection. At most ten requests wait at once.
- [`store.ts`](packages/hub/src/store.ts) is the hub's SQLite file in its state directory: the passkeys (public key, signature counter), the web sessions, and the workstations (public key, name, code, role, status).
- [`registry.ts`](packages/hub/src/registry.ts) holds the connected workstations, the directories each allows, and the sessions with their status. It is the only code that sends commands to workers, and it refuses a session on an unknown or offline workstation, or in a directory the workstation does not allow.
- [`agent.ts`](packages/hub/src/agent.ts) is the hub's LLM: a Pi SDK session kept in memory, with an empty resource loader (no extensions, skills, prompt templates or context files) and three tools of its own, `create_session`, `send_to_session` and `abort_session`, all answered by the registry. It has no tool that reads files, runs commands, fetches pages or answers an approval.
- [`hub.ts`](packages/hub/src/hub.ts) runs one turn at a time. Each turn's prompt is built by code: the registry's state, the pending approvals (id, session, rule, never the command), the session results received since the last turn, then the user's message. It also holds the pending approvals, shows them to every browser, and relays a browser's answer to the workstation after checking it names a pending request and its command hash.

### `packages/worker`

A service on each workstation. It connects to the hub, answers its challenge with `worker.hello` (name, public key, signature, allowed directories, Pi version, its sessions), and runs each session as its own `pi --mode rpc` subprocess.

- [`identity.ts`](packages/worker/src/identity.ts) holds the workstation's Ed25519 private key, created on first start in its state directory with mode 0600; it refuses a key file others can read. The signature payload and the code derivation are shared with the hub through `@pi-lot/protocol/identity`, kept out of the package index so the browser bundle never pulls `node:crypto`.
- [`connection.ts`](packages/worker/src/connection.ts) keeps the WebSocket to the hub open, reconnecting with exponential backoff. It acts on hub commands only after `hub.welcome`, and logs its code while the hub holds it pending.
- [`sessions.ts`](packages/worker/src/sessions.ts) checks every requested directory itself against its allowed directories, symlinks resolved, and launches Pi with project-local Pi files ignored and the interception extension loaded. A read-only session runs in place with the read tools (`read`, `grep`, `find`, `ls`); any other session in a git repository runs in a worktree of its own ([`worktrees.ts`](packages/worker/src/worktrees.ts)), on a branch `pi-lot/<session id>` cut from `origin/HEAD`, under the worker's worktree directory. It reports the last assistant message when Pi settles.
- [`approvals.ts`](packages/worker/src/approvals.ts) listens on `127.0.0.1` for the extension's questions. Each session gets its own random token, passed to Pi in its environment. The endpoint evaluates the call against the policy ([`policy.ts`](packages/worker/src/policy.ts)), checks the grants already given, and otherwise emits `approval.requested` and holds the call until an `approval.answer` arrives from the hub, the session is aborted, or Pi exits. It takes questions, never answers.
- [`rpc.ts`](packages/worker/src/rpc.ts) drives one Pi subprocess over its JSONL protocol.

### `packages/extension`

A Pi extension the worker loads into every session with `-e`. On each `tool_call` it posts the tool name and input to the worker's approvals endpoint and blocks the call unless the answer is `allow`. An unreachable endpoint, a missing token or an unreadable answer blocks too. It holds no policy of its own, and it waits on the session's abort signal, so aborting the session ends the wait.

### `packages/web`

A React chat page, bundled and served by the hub. It first asks `/auth/state`, and shows the passkey registration or sign-in until the browser is signed in. It sends messages and shows replies, queue positions and notices. Pending approvals appear above the conversation as a separate sheet labelled "not session output": the exact command, the workstation, the session, the directory and the rule, the scopes the rule offers, then **Deny** and **Run once on …**. No key approves; Esc denies.

## Data flow

### A message from the chat

```mermaid
sequenceDiagram
  participant C as web client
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

The reply comes back to the client that sent the message. A message that arrives during a turn waits in the queue, and its client gets its position.

### An approval

```mermaid
sequenceDiagram
  participant P as pi + extension
  participant G as worker approvals.ts
  participant H as hub
  participant C as web client
  P->>G: POST /decide (tool, input), session token
  G->>G: policy: push to a protected branch
  G->>H: approval.requested (command, cwd, rule, scopes, hash)
  H-->>C: approval sheet
  C->>H: approval.answer (request id, hash, decision, scope)
  H->>H: request pending? hash matches?
  H->>G: approval.answer
  G->>G: hash matches? scope offered?
  G-->>P: allow, or block with the reason
  G->>H: approval.resolved
  H-->>C: remove the sheet
```

The answer is checked twice, by the hub and by the worker, against the request id and the SHA-256 of the session, tool, directory and command: an answer for a command that changed, or for a request already settled, does nothing. A request settles once. A sensitive rule only offers **Once**; otherwise **For this session** and **Always** record a grant for that rule, in the worker's memory, that later calls match before asking.

### A session result

When a session settles, the worker sends its last assistant message, truncated, as `session.finished`. The hub's code updates the registry and tells the last active client in one line, without the LLM. The excerpt waits for the next turn, wrapped in an `<untrusted>` envelope whose markup is escaped, so text in the excerpt cannot close it or forge the state block.

## State and persistence

The passkeys, web sessions and workstations are in the hub's SQLite file, under its state directory, and survive a restart. Everything else the hub holds is in memory: registry, queue, pending results, pending approvals, and the agent's conversation. A hub restart forgets every workstation and session until workers reconnect and send `worker.hello` again, which carries their sessions.

Each worker keeps its sessions in memory as running subprocesses, and its pending approvals and grants in memory too: a worker restart interrupts every pending approval and forgets every grant. Pi writes each session's transcript to its own session files, as it does for any session. Worktrees stay on disk after their session ends.

## Design decisions

- **A passkey, and a public URL with a host name.** The owner signs in with a passkey: nothing to remember or to leak, and phishing-resistant, since the browser binds each passkey to the hub's host name. That binding is why the hub needs `PI_LOT_PUBLIC_URL` and why it refuses an IP address there: WebAuthn takes a domain as relying party, `localhost` included. A passkey also needs a secure context, so a hub reached by any name other than `localhost` is served over `https`.
- **A key per workstation, approved by the owner.** No secret travels or sits on the hub: the hub stores public keys only, and a stolen hub database admits nobody. The name and role come from the hub's record, so a worker cannot rename itself into another workstation's place. The code the user compares is 40 bits of the key's hash: enough that an attacker cannot grind a key matching the code of a request the user is expecting while it waits.
- **Workers connect out.** No workstation opens a port, and the network only has to reach the hub. The cost is that the hub has no way to reach a workstation whose worker is down.
- **Pi runs as a subprocess, not in the worker's process.** A crash takes down one session, never the worker, and the worker drives the same `pi` binary the user runs by hand. The worker speaks Pi's RPC protocol itself because the SDK's `RpcClient` starts `node` on a script path, which a compiled `pi` binary does not have.
- **The hub's LLM has no general-purpose tools.** It routes; it never reads a file or a page. Everything it learns about work comes through a truncated excerpt marked untrusted, which keeps a prompt injected into a repository from reaching the hub with the hub's own authority.
- **The policy lives in the worker, not in the extension.** The extension forwards every tool call and the worker decides, so the rules and the grants sit in one process the session cannot edit, and a session that tampers with its extension can only lose the ability to run tools.
- **Sessions get worktrees, not the user's checkout.** Two sessions on one repository never share a working tree, and the user's own checkout and branch are never touched. A worktree isolates the repository only: databases, ports, cluster contexts and credentials stay shared with the rest of the workstation.
- **Both sides check the directory.** The registry refuses a directory outside a workstation's allowed list, and the worker checks again after resolving symlinks: a compromised or confused hub cannot make a worker run outside the directories its own configuration allows.
- **Bun runs the TypeScript directly.** No build step: each package exports its sources, and the hub bundles the web client when it serves it.

## Invariants and constraints

- The hub agent's active tools are exactly `create_session`, `send_to_session` and `abort_session`; none answers an approval.
- An approval answer only comes from a browser connected to `/client`, and only reaches a worker when it names a pending request with its command hash.
- Every session the worker starts loads the interception extension, and a tool call it cannot clear with the worker is blocked.
- A worker never starts a session outside its allowed directories, whatever the hub sends.
- A writing session in a git repository runs in its own worktree, never in the directory the hub named.
- Every message crossing a WebSocket is validated against its schema before it is acted on.
- A worker connection is acted on only after its hello is signed for that connection's challenge by a key the owner approved.
- The Pi version is the same for the hub's SDK and the workers' `pi`: Pi's RPC protocol changes between releases. Workers report theirs in `worker.hello`.

## Limitations

- Messages sent while a connection is down are dropped; nothing is acknowledged or resent.
- The only rule asks before a push to `main` or `master`, and it reads the shell text of `bash` calls: `sh -c`, a script written then run, or an alias get past it. It guards against a mistake, not against a session set on escaping it.
- Sessions run as the worker's user and can read what that user reads, credentials included.
- A signed-in browser answers approvals with its session: an approval asks for no passkey of its own.
- The hub serves plain HTTP; exposing it beyond `localhost` takes a reverse proxy that terminates TLS.
- A Pi process a session starts itself (a sub-agent, `pi -p`) does not load the extension unless the session passes it on.
- Worktrees are never removed by pi-lot.
