# Roadmap

Where pi-lot is heading. This is the shape of what is coming, not a list of
tickets: each theme links the GitHub issues that track it. Unless an issue says
otherwise, items are proposals still to be decided, not commitments.

The [vision mockups](design/vision/index.html) show the target interface:
chat at the centre, a sessions tree, a session stream and live session cards.

## The hub agent as the main interface

Today the owner reads dashboards and fills forms. The vision is a conversation
with the hub agent: the owner asks for something, the hub starts the sessions,
and changes its own configuration when asked. The hub proposes a typed change
to its configuration, which code applies after the owner's click (a passkey is
required when the change widens what agents may do), and every change can be
undone. Tracked in
[#70](https://github.com/Haibread/pi-lot/issues/70).

## Long-lived agents and where sessions run

Sessions are throwaway. Alongside them, long-lived agents (an SRE agent living
in a cluster for weeks, woken by an alert or a schedule, keeping what it
learned) and worker labels to say where work may run. Sessions could also run
in sandboxed pods on Kubernetes, for work that needs no workstation. See
[#73](https://github.com/Haibread/pi-lot/issues/73) and
[#29](https://github.com/Haibread/pi-lot/issues/29).

## Project notes and memory

What a session learns about a repository should reach the next one. The hub
passes the project's note to the sessions it starts, sessions propose notes
that the owner keeps or discards, and the hub gains memory and project
routing. See [#71](https://github.com/Haibread/pi-lot/issues/71),
[#72](https://github.com/Haibread/pi-lot/issues/72) and
[#5](https://github.com/Haibread/pi-lot/issues/5).

## Configuration pushed by the hub

The hub pushes the pi configuration (model, provider, packages) its
workstations run with, so every worker is the same and a new workstation needs
no hand setup. See [#90](https://github.com/Haibread/pi-lot/issues/90).

## Sign-in alternatives

The web interface signs in with a passkey only. Alternatives under discussion
include OIDC, identity from a reverse proxy and other factors. This is a
proposal still to be decided. See
[#88](https://github.com/Haibread/pi-lot/issues/88).

## Budgets and spend

Budgets per agent and per session, so an always-on agent cannot quietly burn
the month, and a view of spend, errors and feedback over time with routing
evaluations. The budget design is a proposal still to be decided. See
[#91](https://github.com/Haibread/pi-lot/issues/91) and
[#6](https://github.com/Haibread/pi-lot/issues/6).

## Sessions interface

A session shows its sub-sessions in the tree
([#92](https://github.com/Haibread/pi-lot/issues/92)), lets the owner review
its changes and open its pull request
([#93](https://github.com/Haibread/pi-lot/issues/93)), shows progress from its
tool output ([#94](https://github.com/Haibread/pi-lot/issues/94)), and the
interface gains a command palette
([#95](https://github.com/Haibread/pi-lot/issues/95)).

## Web redesign

The chat with the hub moves to the centre of the interface. A tree of
workers, sessions and sub-sessions lets each session open onto a stream of
what it does, and live session cards appear in the chat as work starts and
finishes. The dashboard stays as a view of its own beside the chat. The
[mockups](design/vision/index.html) are the visual reference.
