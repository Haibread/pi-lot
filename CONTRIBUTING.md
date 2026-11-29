# Contributing

Issues and pull requests go through [GitHub](https://github.com/Haibread/pi-lot). The short version: `mise install`, `task setup`, then keep `task lint` and `task test` green.

## Development setup

Install [mise](https://mise.jdx.dev/getting-started.html); it installs every other tool at the version [`mise.toml`](mise.toml) pins (Bun, Pi, Task, pre-commit, actionlint, Trivy). From a fresh clone:

```sh
mise trust
```

```sh
mise install
```

```sh
task setup
```

`task setup` installs the workspace dependencies and the git hooks. `task test` passing proves the setup works.

The code is TypeScript, run by Bun directly: there is no build step. Each package under [`packages/`](packages) exports its `src/index.ts`:

| Package                         | Holds                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| [`protocol`](packages/protocol) | message schemas shared by the hub, the worker and the web client                   |
| [`hub`](packages/hub)           | the hub process                                                                    |
| [`worker`](packages/worker)     | the workstation service                                                            |
| [`terminal`](packages/terminal) | the terminal client that talks to the hub, follows a session and sends it messages |
| [`web`](packages/web)           | the web interface the hub serves                                                   |
| [`browser`](packages/browser)   | the Chromium tests of the web interface                                            |

[ARCHITECTURE.md](ARCHITECTURE.md) explains how they fit together.

See [README.md](README.md#getting-started) for running the project.

## Running the tests

The whole suite, which must pass before a pull request:

```sh
task test
```

One file, or the tests whose name matches a pattern:

```sh
task test -- packages/protocol/test/channel.test.ts
```

```sh
task test -- -t "malformed JSON"
```

Tests live in each package's `test/` directory and use `bun:test`. None needs a network or an LLM key:

- the hub's tests sign in with a software passkey ([`authenticator.ts`](packages/hub/test/authenticator.ts)) that builds real WebAuthn attestations and assertions, so the hub's verification runs unchanged;
- the hub's tests script the LLM with Pi's `faux` provider, and its server test runs a real worker against a fake `pi` ([`fake-pi.ts`](packages/worker/test/fixtures/fake-pi.ts)) that reports tool calls, assistant text, a written file and context use as Pi does;
- the server tests also break a link on purpose: a full queue to an offline workstation, and an event sent while the hub is down ([`server.test.ts`](packages/hub/test/server.test.ts));
- the Discord adapter's tests drive it through a fake gateway in place of discord.js ([`discord.test.ts`](packages/hub/test/discord.test.ts)), so no test reaches Discord or needs a bot token;
- voice messages are heard and spoken by a fake speech API that answers from memory, and the Mistral client's requests go to a recording `fetch` ([`voice.test.ts`](packages/hub/test/voice.test.ts)), so no test reaches Mistral or needs its key;
- the worker's RPC test, which starts the `pi` mise installs, is skipped when no `pi` is on the `PATH` ([`rpc.test.ts`](packages/worker/test/rpc.test.ts));
- the terminal client's tests run it against a stand-in for the hub's `/terminal` endpoint ([`run.test.ts`](packages/terminal/test/run.test.ts)), and the hub's server tests send a terminal every input a browser may send, to check only a message to the hub, following and messaging a session go through ([`server.test.ts`](packages/hub/test/server.test.ts));
- the worker's session tests create throwaway git repositories, so `git` must be installed.

The pages are also driven in a real browser, which `task test` does not run:

```sh
task test:browser
```

It downloads the Chromium that the pinned `playwright-core` expects, then plays setup, sign-in, sign-out, a workstation approval, a chat message that starts a session on the workstation, the navigation between the sections at desktop and phone widths, a message steering a session from **Live**, a session's tool calls, text and context use shown in **Live**, and a terminal token created with a passkey then revoked, which disconnects its terminal, through Chromium's virtual WebAuthn authenticator, against an in-process hub with a scripted model and a real worker on the fake `pi` ([`flows.browser.ts`](packages/browser/test/flows.browser.ts)). The file is not named `*.test.ts`, so `bun test` skips it. A change to a screen in `packages/web` comes with a step there when it adds a flow.

A new behaviour comes with its tests, and a fix with a test that fails without it.

## Dev instance

A dev instance runs next to a normal one: its own port and state, so the two never share data.

```sh
task dev
```

It starts the hub on port 8485 with debug logs and a worker named `dev-<hostname>`, in the foreground; Ctrl-C stops both. The hub's state lives in `~/.local/state/pi-lot-dev`, the worker's in `~/.local/state/pi-lot-worker-dev` and its worktrees in `~/.cache/pi-lot-dev/worktrees`. The hub runs with [`--dev-no-auth`](README.md#without-authentication): `http://localhost:8485` opens with no passkey, and any program on this machine can drive the hub, and so run commands in the dev worker's directories, while it runs. The worker logs the code to check when you approve it under **Needs you**. The worker retries until the hub listens, and the hub ignores `PI_LOT_DISCORD_TOKEN` and `PI_LOT_DISCORD_OWNER_ID`, so a dev hub never runs a second bot on the token of the normal one.

The hub's model is `$PI_LOT_MODEL`, or `anthropic/claude-sonnet-5-5` when it is unset; the directory sessions may run in is `~/pilot-demo`, created as a git repository when missing. Both are variables:

```sh
task dev MODEL=openai/gpt-5 DIRS="$HOME/src/scratch"
```

Talk to the dev hub from the terminal, with no token:

```sh
task dev:chat
```

`task dev:reset` deletes the dev state and worktrees, and nothing else.

## Pre-commit hooks

The hooks in [`.pre-commit-config.yaml`](.pre-commit-config.yaml) must pass before a commit is pushed. `task setup` installs them.

```sh
pre-commit run --all-files
```

```sh
pre-commit run <hook-id> --all-files
```

| Hook                         | Checks                                                                               | When it fails                                    |
| ---------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `biome`                      | formatting and lint of TypeScript, JSON and YAML                                     | fixes what it can; re-run, then fix what is left |
| `typecheck`, `typecheck-web` | `tsc --noEmit` over the server packages, then over `packages/web` with the DOM types | fix the type error; no `any`, no `@ts-ignore`    |
| `gitleaks`                   | secrets in the staged changes                                                        | remove the secret and rotate it                  |
| `no-co-authors`              | `Co-Authored-By:` and `Generated with` lines in the commit message                   | rewrite the message                              |

`biome` and the type checks run the versions in `bun.lock`, so they need `bun install` first. The React lint rules are enabled explicitly for `packages/web` in `biome.json`, because Biome's automatic detection of them depends on the checkout's path: left to it, a worktree under a hidden directory such as `~/.cache` lints differently from CI. `--no-verify` and `SKIP=` are not the fix: CI runs the same hooks.

## Continuous integration

| Workflow                                             | Purpose                                                   | Reproduce locally                             |
| ---------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------- |
| [`quality.yaml`](.github/workflows/quality.yaml)     | quality gate: every hook, the tests, the browser tests    | `task lint`, `task test`, `task test:browser` |
| [`security.yaml`](.github/workflows/security.yaml)   | vulnerability and secret scan of the checkout, also daily | `trivy fs --scanners vuln,secret .`           |
| [`scorecard.yaml`](.github/workflows/scorecard.yaml) | OpenSSF Scorecard grading of the repository               | —                                             |

The `lint`, `test` and `browser` jobs of `quality` and the `trivy fs` job of `security` are the checks a pull request needs. The daily `security` run can go red with no change of yours: a new CVE was published against a dependency.

## Logo

The logo lives in [`docs/images/`](docs/images) as hand-written SVG: `logo.svg` (the mark), `logo-wordmark.svg` (mark and name), `logo-animated.svg` (the README header) and `icon.svg`. The first three follow the reader's light or dark setting. Text is drawn as paths, so every file renders the same on any machine.

`social-preview.png` is the image GitHub shows when the repository is shared. It is exported from `social-preview.svg` with [`rsvg-convert`](https://gitlab.gnome.org/GNOME/librsvg) whenever that SVG changes, then uploaded by hand under the repository's _Settings → General → Social preview_:

```sh
rsvg-convert -w 1280 docs/images/social-preview.svg -o docs/images/social-preview.png
```

## Submitting a change

- Commit subjects are imperative and lowercase, with an optional `area:` prefix (`hub: route by project`); `git log --oneline` is the reference.
- A pull request keeps CI green and updates the documentation it affects in the same change.
- [`renovate.json`](renovate.json) drives dependency updates; Pi packages arrive in a pull request of their own, because the RPC protocol changes between Pi releases.
