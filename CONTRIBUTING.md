# Contributing

Issues and pull requests go through [GitHub](https://github.com/Haibread/pi-lot). The short version: `mise install`, `task setup`, then keep `task lint` and `task test` green.

## Development setup

Install [mise](https://mise.jdx.dev/getting-started.html); it installs every other tool at the version [`mise.toml`](mise.toml) pins (Bun, Pi, Task, pre-commit, actionlint, Trivy, Caddy). From a fresh clone:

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

| Package                           | Holds                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| [`protocol`](packages/protocol)   | message schemas shared by the hub, the worker and the web client                    |
| [`hub`](packages/hub)             | the hub process                                                                     |
| [`worker`](packages/worker)       | the workstation service                                                             |
| [`extension`](packages/extension) | the Pi extension that sends every tool call of a session to the worker              |
| [`terminal`](packages/terminal)   | the terminal client that follows a session, sends it messages and applies proposals |
| [`web`](packages/web)             | the web interface the hub serves                                                    |
| [`browser`](packages/browser)     | the Chromium tests of the web interface                                             |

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
- the hub's tests script the LLM with Pi's `faux` provider, and its server test runs a real worker against a fake `pi` ([`fake-pi.ts`](packages/worker/test/fixtures/fake-pi.ts)) that asks the approvals endpoint through the real extension and reports tool calls, assistant text, a written file and context use as Pi does;
- the server tests also break a link on purpose: a full queue to an offline workstation, and a worker that restarts with an approval pending ([`server.test.ts`](packages/hub/test/server.test.ts));
- the Discord adapter's tests drive it through a fake gateway in place of discord.js ([`discord.test.ts`](packages/hub/test/discord.test.ts)), so no test reaches Discord or needs a bot token;
- voice messages are heard and spoken by a fake speech API that answers from memory, and the Mistral client's requests go to a recording `fetch` ([`voice.test.ts`](packages/hub/test/voice.test.ts)), so no test reaches Mistral or needs its key;
- the worker tests that start the `pi` mise installs are skipped when no `pi` is on the `PATH`: one talks RPC to it, the others give it a local fake OpenAI-compatible model that calls `bash`, to check the extension holds the call until an answer, and that a `pi -p` the session runs from `bash` loads it through the wrapper and asks as that session ([`pi-extension.test.ts`](packages/worker/test/pi-extension.test.ts));
- the terminal client's tests run it against a stand-in for the hub's `/terminal` endpoint ([`run.test.ts`](packages/terminal/test/run.test.ts)), and the hub's server tests send a terminal every input a browser may send, to check only following and messaging a session, and applying a proposal, go through ([`server.test.ts`](packages/hub/test/server.test.ts));
- the change proposals' tests write a `hub.yaml` and a `policy.yaml` with comments in a throwaway directory and check what a click writes there byte for byte ([`proposals.test.ts`](packages/hub/test/proposals.test.ts));
- the worker's session tests and the hub's memory tests create throwaway git repositories, so `git` must be installed.

The pages are also driven in a real browser, which `task test` does not run:

```sh
task test:browser
```

It downloads the Chromium that the pinned `playwright-core` expects, then plays setup, sign-in, sign-out, a workstation approval, an approval answer, the navigation between the sections at desktop and phone widths, a message steering a session from **Live**, a session's tool calls, text and changed files shown in **Live**, a grant revoked from **Machines**, a second passkey added then removed, a terminal token created with a passkey then revoked, which disconnects its terminal, and a recovery link opened in another browser, through Chromium's virtual WebAuthn authenticator, against an in-process hub with a scripted model and a real worker on the fake `pi` ([`flows.browser.ts`](packages/browser/test/flows.browser.ts)). The file is not named `*.test.ts`, so `bun test` skips it. A change to a screen in `packages/web` comes with a step there when it adds a flow.

The reverse proxy configuration in [`deploy/Caddyfile`](deploy/Caddyfile) is tested separately, against the Caddy that `mise.toml` pins:

```sh
task test:proxy
```

It starts a hub behind Caddy over https, with Caddy's internal certificate authority, and checks the page, the `Secure` session cookie, the `/client` WebSocket accepted or refused by origin and session, a real worker connecting over `wss://`, and the terminal client listing sessions over `wss://` with its token in a header ([`proxy.proxy.ts`](packages/browser/test/proxy.proxy.ts)). Like the browser tests, it is not named `*.test.ts`, so `bun test` skips it.

The routing cases of [`packages/hub/evals/routing.yaml`](packages/hub/evals/routing.yaml) are replayed against a real model by hand, never by `task test` or CI:

```sh
PI_LOT_MODEL=<provider/id> task eval
```

It needs the model's credentials in the environment and spends tokens; see the [README](README.md) for its options. `task test` only checks that the case file loads and that the comparison and the replay work against a scripted model ([`evals.test.ts`](packages/hub/test/evals.test.ts)). A change to the hub's built-in rules or to how its prompt is built comes with a case when it changes which tool the hub picks.

A new behaviour comes with its tests, and a fix with a test that fails without it.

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

| Workflow                                             | Purpose                                                                | Reproduce locally                                                |
| ---------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [`quality.yaml`](.github/workflows/quality.yaml)     | quality gate: every hook, the tests, the browser tests, the proxy test | `task lint`, `task test`, `task test:browser`, `task test:proxy` |
| [`security.yaml`](.github/workflows/security.yaml)   | vulnerability and secret scan of the checkout, also daily              | `trivy fs --scanners vuln,secret .`                              |
| [`scorecard.yaml`](.github/workflows/scorecard.yaml) | OpenSSF Scorecard grading of the repository                            | —                                                                |

The `lint`, `test`, `browser` and `proxy` jobs of `quality` and the `trivy fs` job of `security` are the checks a pull request needs. The daily `security` run can go red with no change of yours: a new CVE was published against a dependency.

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
