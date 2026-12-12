# Contributing

Report bugs and feature requests in the
[issue tracker](https://github.com/Haibread/pi-lot/issues). Report a
vulnerability privately instead, as [SECURITY.md](SECURITY.md) describes.

## Development setup

Install [mise](https://mise.jdx.dev/getting_started.html); it installs Node.js,
Task, pre-commit and every binary the hooks call, at the versions pinned in
[`mise.toml`](mise.toml). Its tools must be on your `PATH`, through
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

`task setup` installs the npm dependencies and the git hooks. With
`mise activate` in your shell it runs again on every entry into the
repository. `task test` going green proves the setup works.

See [README.md](README.md#getting-started) for running the project.

## Running the tests

The whole suite, unit tests only, with no service to start:

```sh
task test
```

A single file or a single test:

```sh
task test -- tests/config.test.ts
```

```sh
task test -- -t "parses the allowlist"
```

The unit tests drive `Bot` with a fake `ChatApi` and a fake `Agent`; nothing
reaches Synapse or pi.

The end-to-end check is manual, against the running stack: `task dev`, which
[`scripts/dev-env.ts`](scripts/dev-env.ts) seeds and checks, then write to the
bot as [README.md](README.md#usage) describes, with `task logs` open. To check
a clean install without touching your own data, run it under another Compose
project, after `task down`: `COMPOSE_PROJECT_NAME=pi-lot-e2e task dev`,
then `docker compose -p pi-lot-e2e down --volumes`.
Without a valid `CLAUDE_CODE_OAUTH_TOKEN`, the bot still joins and answers
with `The agent failed: Not logged in`, which proves the whole Matrix path.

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

| Hook               | Checks                                                   | Fix                                      |
| ------------------ | -------------------------------------------------------- | ---------------------------------------- |
| `biome`            | TypeScript, JSON, YAML, Markdown and SVG lint and format | re-run: it rewrites the files it can fix |
| `tsc`              | type checking                                            | fix the reported type error              |
| `no-co-authors`    | commit message has no co-author or attribution line      | rewrite the message                      |
| `zizmor`           | GitHub Actions workflow security and schema              | fix the reported finding                 |
| `hadolint`         | Dockerfile lint, ShellCheck on `RUN` lines               | fix the reported rule                    |
| `trivy-dockerfile` | Dockerfile misconfigurations (`DS-` checks)              | fix the reported check                   |

Biome covers Markdown and SVG because its Markdown formatter and its SVG lint are
enabled by default in the pinned version, not behind an experimental flag; HTML
is left out, as its support is experimental and the repository has none.

`--no-verify` and `SKIP=` are not the fix: a red hook is a real finding.

## Continuous integration

| Workflow                                             | Purpose                                                                                                                                   | Reproduce locally                                                                                                                                                                   |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`quality.yaml`](.github/workflows/quality.yaml)     | quality gate: the pre-commit hooks, then the tests                                                                                        | `task lint`, `task test`                                                                                                                                                            |
| [`security.yaml`](.github/workflows/security.yaml)   | Trivy scan of the dependencies and the tree for secrets (`trivy fs`), and of the bot's image, built from the `Dockerfile` (`trivy image`) | `trivy fs --scanners vuln,secret .`; `docker build -t pi-lot-bot:scan .` then `trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 pi-lot-bot:scan` |
| [`scorecard.yaml`](.github/workflows/scorecard.yaml) | OpenSSF Scorecard analysis, behind the README badge                                                                                       | —                                                                                                                                                                                   |

The `lint` and `test` jobs of `quality` and the `trivy fs` job of `security`
are the checks a pull request needs; `trivy image` reports on every pull
request too. `security` also runs daily, so it can fail on a new CVE with no change of yours. The image is
rebuilt for each scan, as nothing publishes it. No job needs a secret.

## Submitting a change

Commit subjects are imperative and lowercase; `git log --oneline` is the
reference.
