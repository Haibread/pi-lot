# Security policy

## Reporting a vulnerability

Report it privately through GitHub: [open a draft security advisory](https://github.com/Haibread/pi-lot/security/advisories/new). Only the maintainers and you can see it.

Never report a vulnerability in a public issue, pull request or discussion: that discloses it before it is fixed.

A useful report holds:

- the affected commit or version;
- the steps to reproduce;
- the impact as you see it.

## Supported versions

The default branch is the only supported version.

## Scope

In scope, pi-lot's own code:

- the hub: its channel adapters, its web interface, its WebSocket endpoint for workers, and anything that lets a message or a page lead the hub's LLM to act on a workstation;
- the worker service: workstation enrolment and authentication, and the path approvals take;
- the interception extension loaded into workstation sessions.

Out of scope:

- a vulnerability in a dependency that is already public upstream: report it there;
- a finding that needs an already-compromised hub host, workstation or user account;
- scanner output with no path to exploitation.

## What happens next

Reports are handled on a best-effort basis.

1. The report is acknowledged.
2. Its impact is assessed with you in the advisory.
3. The fix is prepared in the advisory's private fork.
4. The fix is merged and released.
5. The advisory is published, with a CVE requested through GitHub when the impact warrants one, and you are credited unless you prefer otherwise.
