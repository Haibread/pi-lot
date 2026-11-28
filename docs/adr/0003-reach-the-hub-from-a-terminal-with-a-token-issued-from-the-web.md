# 0003. Reach the hub from a terminal with a token issued from the web interface

- **Status**: accepted
- **Date**: 2026-11-28

## Context

At a workstation, the owner wants to follow a session from a terminal pane and send it messages, without a browser. The hub admits two kinds of connection: browsers on `/client`, with a passkey session cookie and the hub's origin, and workers on `/worker`, with an Ed25519 key the owner approved. A terminal has neither a WebAuthn authenticator nor a reason to hold a workstation's key, and a passkey ceremony cannot run in a shell. The design treats the terminal as a limited client: it does not answer approvals, and its messages are told apart from the owner's own.

## Decision

A terminal client (`packages/terminal`) connects to a third WebSocket endpoint, `/terminal`, on the hub's public URL, with a bearer token in the `Authorization` header. The owner creates a named token under **Machines** after a fresh passkey confirmation, which it spends; the hub shows it once, stores its SHA-256 hash bound to that passkey, lists it with when it was last used, and revokes it on request, when its passkey is removed, or on a recovery, closing its connection at once.

The hub's server accepts two inputs from a terminal, following a session and sending it a message, through a terminal channel adapter (`channels/terminal.ts`). Every other input is refused by code. The hub marks the session turn a terminal's message starts or steers.

## Consequences

- The owner follows and steers sessions from any shell that reaches the hub, behind the same reverse proxy as the web interface, with no extra rule.
- A token is a bearer secret on a workstation's disk or environment: whoever reads it follows the owner's sessions, reads their activity, and messages them until the owner revokes it. Session messages can make a session act, within the worker's approval gate.
- The hub holds a new credential type with its own table, routes and revocation path, and a second non-browser endpoint to keep refusing everything a terminal may not do.
- A terminal cannot answer approvals, enrol workstations or change passkeys, tokens, grants or the policy: those stay behind a passkey in a browser, or the owner's Discord account.

## Alternatives considered

- **A device-code flow bound to a passkey:** the terminal shows a code that a signed-in browser approves, and receives a session tied to that passkey. Stronger binding, but a second ceremony and expiry handling for a client the design limits anyway.
- **Reusing the workstation's key on `/worker`:** no new secret, but a terminal would speak as a workstation, and a compromised session on that workstation could reuse it.
- **Reaching the hub through `hub.sock`:** only from the hub's own machine, while the terminal runs on the workstations.
