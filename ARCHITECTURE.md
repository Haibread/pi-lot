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
    pi["pi --mode rpc"]
  end
  browser -->|"WebSocket /client, JSON"| server
  server --> hub
  hub -->|"prompt with state"| agent
  agent -->|"create_session, send_to_session"| registry
  worker -->|"WebSocket /worker, outbound, bearer token"| server
  registry -->|"session.create, session.send"| worker
  worker -->|"JSONL over stdin/stdout"| pi
```

## Components

### `packages/protocol`

The messages exchanged between hub and worker, and between the web client and the hub, as zod schemas. Every hub ↔ worker message is an envelope carrying the protocol version, an id and a per-connection sequence number. A message with another version, an unknown type or a body that fails its schema is rejected at parse time, on both sides.

Hub → worker commands: `session.create`, `session.send`. Worker → hub events: `worker.hello`, `session.started`, `session.finished`, `session.error`.

### `packages/hub`

One process, holding everything the hub knows in memory.

- [`server.ts`](packages/hub/src/server.ts) serves the web client and two WebSocket endpoints. `/worker` accepts a connection only with the shared worker token; `/client` accepts one only from the hub's own origin. A second worker connection under a name already connected replaces the first.
- [`registry.ts`](packages/hub/src/registry.ts) holds the connected workstations, the directories each allows, and the sessions with their status. It is the only code that sends commands to workers, and it refuses a session on an unknown or offline workstation, or in a directory the workstation does not allow.
- [`agent.ts`](packages/hub/src/agent.ts) is the hub's LLM: a Pi SDK session kept in memory, with an empty resource loader (no extensions, skills, prompt templates or context files) and two tools of its own, `create_session` and `send_to_session`, both answered by the registry. It has no tool that reads files, runs commands or fetches pages.
- [`hub.ts`](packages/hub/src/hub.ts) runs one turn at a time. Each turn's prompt is built by code: the registry's state, the session results received since the last turn, then the user's message.

### `packages/worker`

A service on each workstation. It connects to the hub, announces itself with `worker.hello` (name, allowed directories, Pi version, its sessions), and runs each session as its own `pi --mode rpc` subprocess.

- [`connection.ts`](packages/worker/src/connection.ts) keeps the WebSocket to the hub open, reconnecting with exponential backoff.
- [`sessions.ts`](packages/worker/src/sessions.ts) checks every requested directory itself against its allowed directories, symlinks resolved, launches Pi there with the read-only tools (`read`, `grep`, `find`, `ls`) and project-local Pi files ignored, and reports the last assistant message when Pi settles.
- [`rpc.ts`](packages/worker/src/rpc.ts) drives one Pi subprocess over its JSONL protocol.

### `packages/web`

A React chat page, bundled and served by the hub. It sends messages and shows replies, queue positions and notices.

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

### A session result

When a session settles, the worker sends its last assistant message, truncated, as `session.finished`. The hub's code updates the registry and tells the last active client in one line, without the LLM. The excerpt waits for the next turn, wrapped in an `<untrusted>` envelope whose markup is escaped, so text in the excerpt cannot close it or forge the state block.

## State and persistence

All hub state is in memory: registry, queue, pending results, and the agent's conversation. A hub restart forgets every workstation and session until workers reconnect and send `worker.hello` again, which carries their sessions.

Each worker keeps its sessions in memory as running subprocesses. Pi writes each session's transcript to its own session files, as it does for any session.

## Design decisions

- **Workers connect out.** No workstation opens a port, and the network only has to reach the hub. The cost is that the hub has no way to reach a workstation whose worker is down.
- **Pi runs as a subprocess, not in the worker's process.** A crash takes down one session, never the worker, and the worker drives the same `pi` binary the user runs by hand. The worker speaks Pi's RPC protocol itself because the SDK's `RpcClient` starts `node` on a script path, which a compiled `pi` binary does not have.
- **The hub's LLM has no general-purpose tools.** It routes; it never reads a file or a page. Everything it learns about work comes through a truncated excerpt marked untrusted, which keeps a prompt injected into a repository from reaching the hub with the hub's own authority.
- **Both sides check the directory.** The registry refuses a directory outside a workstation's allowed list, and the worker checks again after resolving symlinks: a compromised or confused hub cannot make a worker run outside the directories its own configuration allows.
- **Bun runs the TypeScript directly.** No build step: each package exports its sources, and the hub bundles the web client when it serves it.

## Invariants and constraints

- The hub agent's active tools are exactly `create_session` and `send_to_session`.
- A worker never starts a session outside its allowed directories, whatever the hub sends.
- Workstation sessions run with read-only tools only.
- Every message crossing a WebSocket is validated against its schema before it is acted on.
- The Pi version is the same for the hub's SDK and the workers' `pi`: Pi's RPC protocol changes between releases. Workers report theirs in `worker.hello`.

## Limitations

- The web interface has no authentication: the hub listens on `127.0.0.1` by default and must not be exposed.
- Workers authenticate with one shared token.
- Messages sent while a connection is down are dropped; nothing is acknowledged or resent.
- Sessions cannot change files, run commands or push: nothing asks for an approval.
