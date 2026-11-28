# 0001. Reach the hub from Discord through a bot adapter inside the hub process

- **Status**: accepted
- **Date**: 2026-11-28

## Context

The web interface is the only way to talk to the hub, and it needs a browser signed in with a passkey. The owner wants to reach the hub from a phone chat they already use, and to get answers and approval requests on the channel they asked from. Discord is that chat. More channels follow (voice messages, a terminal client), so whatever Discord needs from the hub, the next channel needs too.

Discord bots receive messages over an outbound gateway WebSocket and send through Discord's HTTP API: no port opens on the hub's machine. A bot sees every message in the channels it can read, from anyone.

## Decision

The hub gains a channel contract (`packages/hub/src/channel.ts`): normalised input, neutral output, declared capabilities with fallbacks. The web client becomes one adapter of it, and a Discord adapter (`packages/hub/src/channels/`), built on discord.js, runs inside the hub process.

The adapter accepts one Discord user id, set in the hub's configuration, and ignores everyone else without a reply. Approval buttons call the same hub method as the web interface, so an answer goes from the click to the workstation without the LLM. The bot token is read from the environment only.

## Consequences

- The owner can chat with the hub and answer approvals from Discord, on any device logged into their Discord account.
- Discord becomes a party the hub trusts: whoever controls the owner's Discord account can approve commands, without a passkey. The approval's security is no stronger than that account's.
- Discord stores every message the hub sends there, session excerpts included, out of pi-lot's reach.
- The hub process depends on discord.js and on Discord's gateway being reachable; an outage there leaves the web interface working.
- Adding a channel means writing an adapter against the contract, with no change to the hub's turn logic.

## Alternatives considered

- **A separate bridge process talking to the hub over `/client`:** it would need a passkey session or a new kind of credential for a non-browser client, and a second process to run, for an adapter with no logic of its own.
- **Discord's HTTP interactions endpoint instead of the gateway:** it would require the hub to be reachable from the internet, which the outbound-only gateway avoids.
- **`@discordjs/core` instead of discord.js:** lighter, but the adapter would rebuild the caching of direct-message channels and the message builders discord.js already provides.
