# Contributing

Report bugs and feature requests in the
[issue tracker](https://github.com/Haibread/pi-lot/issues). Report a
vulnerability privately instead, as [SECURITY.md](SECURITY.md) describes.

## Development setup

Install [mise](https://mise.jdx.dev/getting_started.html); it installs Node.js,
Python, uv, Task, pre-commit and every binary the hooks call, at the versions
pinned in [`mise.toml`](mise.toml). Its tools must be on your `PATH`, through
`mise activate` or mise's shims directory (see
[README.md](README.md#prerequisites)). Then, from a fresh clone:

```sh
mise trust
```

```sh
mise install
```

```sh
task setup
```

`task setup` installs the npm dependencies, the voice worker's Python
environment in `voice/.venv` with [uv](https://docs.astral.sh/uv/), and the
git hooks. With
`mise activate` in your shell it runs again on every entry into the
repository. `task test` going green proves the setup works.

See [README.md](README.md#getting-started) for running the project.

## Running the tests

Both suites, the bot's (Vitest) and the voice worker's (pytest), unit tests
only, with no service to start:

```sh
task test
```

A single file or a single test of the bot:

```sh
task test:bot -- tests/config.test.ts
```

```sh
task test:bot -- -t "parses the allowlist"
```

Of the voice worker, with paths relative to `voice/`:

```sh
task test:voice -- tests/test_relay.py
```

```sh
task test:voice -- -k answers_the_only_waiting_question
```

The bot's tests drive `Bot` with a fake `ChatApi` and a fake `Agent`; nothing
reaches Synapse or pi. The voice worker's tests run its client, tools and
event relay against a fake of the local API served on a local port, with a
fake in place of the LiveKit session; nothing reaches LiveKit, Mistral or
OpenRouter. Their line and branch coverage, with an HTML report in
`voice/htmlcov/`:

```sh
task coverage:voice
```

Add a Python dependency to the voice worker with `uv add` from `voice/`, never
by editing `pyproject.toml`: `uv.lock` pins it.

The end-to-end check is manual, against the running stack: `task dev`, which
[`scripts/dev-env.ts`](scripts/dev-env.ts) seeds and checks, then write to the
bot as [README.md](README.md#usage) describes, with `task logs` open. To check
a clean install without touching your own data, run it under another Compose
project, after `task down`: `COMPOSE_PROJECT_NAME=pi-lot-e2e task dev`,
then `docker compose -p pi-lot-e2e down --volumes`.
Without a valid `CLAUDE_CODE_OAUTH_TOKEN`, the bot still joins and answers
with `The agent failed: Not logged in`, which proves the whole Matrix path.

The voice path runs under the same project with `COMPOSE_PROFILES=voice`: once
`docker compose ps` shows `voice` healthy, the worker is registered with
LiveKit. A call, from `task voice:call`, takes the real Mistral and OpenRouter
keys and a microphone, so it stays a manual check; without them the page
still connects and receives the agent's audio track, and the worker logs the
providers' `401`.

New behaviour comes with tests; a fix comes with a regression test.

## Pre-commit hooks

Hooks must pass before a commit. The list is in
[`.pre-commit-config.yaml`](.pre-commit-config.yaml).

```sh
pre-commit run --all-files
```

```sh
pre-commit run <hook-id> --all-files
```

| Hook                     | Checks                                                               | Fix                                      |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------------------- |
| `biome`                  | TypeScript, JavaScript, JSON, YAML, Markdown and SVG lint and format | re-run: it rewrites the files it can fix |
| `tsc`                    | type checking                                                        | fix the reported type error              |
| `ruff-check`             | Python lint, including PEP 8 naming                                  | re-run: it fixes what it can             |
| `ruff-format`            | Python format                                                        | re-run: it rewrites the files            |
| `pyright`                | Python type checking, against `voice/.venv`                          | fix the reported type error              |
| `no-co-authors`          | commit message has no co-author or attribution line                  | rewrite the message                      |
| `zizmor`                 | GitHub Actions workflow security and schema                          | fix the reported finding                 |
| `hadolint`               | Dockerfile lint, ShellCheck on `RUN` lines                           | fix the reported rule                    |
| `trivy-dockerfile`       | Dockerfile misconfigurations (`DS-` checks)                          | fix the reported check                   |
| `trivy-dockerfile-voice` | the same, on `voice/Dockerfile`                                      | fix the reported check                   |

Biome covers Markdown and SVG because its Markdown formatter and its SVG lint are
enabled by default in the pinned version, not behind an experimental flag; HTML
is left out, as its support is experimental and the repository has none.

`--no-verify` and `SKIP=` are not the fix: a red hook is a real finding.

## Continuous integration

| Workflow                                             | Purpose                                                                                                                                                                                  | Reproduce locally                                                                                                                                                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`quality.yaml`](.github/workflows/quality.yaml)     | quality gate: the pre-commit hooks, then the tests                                                                                                                                       | `task lint`, `task test`                                                                                                                                                                                                       |
| [`security.yaml`](.github/workflows/security.yaml)   | Trivy scan of the dependencies and the tree for secrets (`trivy fs`), and of the bot's and the voice worker's images, built from the `Dockerfile` and `voice/Dockerfile` (`trivy image`) | `trivy fs --scanners vuln,secret .`; `docker build -t pi-lot-voice:scan voice` then `trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 pi-lot-voice:scan`, and the same for the bot from `.` |
| [`scorecard.yaml`](.github/workflows/scorecard.yaml) | OpenSSF Scorecard analysis, behind the README badge                                                                                                                                      | —                                                                                                                                                                                                                              |

The `lint` and `test` jobs of `quality` and the `trivy fs` job of `security`
are the checks a pull request needs; `trivy image` reports on every pull
request too. `security` also runs daily, so it can fail on a new CVE with no change of yours. The images are
rebuilt for each scan, as nothing publishes them. No job needs a secret.

## Submitting a change

Commit subjects are imperative and lowercase; `git log --oneline` is the
reference.
