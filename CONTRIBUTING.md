# Contributing

Issues and pull requests go through [GitHub](https://github.com/Haibread/pi-lot). The short version: `mise install`, `task setup`, then keep `task lint` and `task test` green.

## Development setup

Install [mise](https://mise.jdx.dev/getting-started.html); it installs every other tool at the version [`mise.toml`](mise.toml) pins (Bun, Task, pre-commit, actionlint, Trivy). From a fresh clone:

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

The code is TypeScript, run by Bun directly: there is no build step. Each package under [`packages/`](packages) exports its `src/index.ts`.

See [README.md](README.md#getting-started) for running the project.

## Running the tests

The whole suite, which must pass before a pull request:

```sh
task test
```

One file, or the tests whose name matches a pattern:

```sh
task test -- packages/protocol/test/envelope.test.ts
```

```sh
task test -- -t "round-trips"
```

Tests live in each package's `test/` directory and use `bun:test`. They need no network, no LLM key and no running Pi. A new behaviour comes with its tests, and a fix with a test that fails without it.

## Pre-commit hooks

The hooks in [`.pre-commit-config.yaml`](.pre-commit-config.yaml) must pass before a commit is pushed. `task setup` installs them.

```sh
pre-commit run --all-files
```

```sh
pre-commit run <hook-id> --all-files
```

| Hook | Checks | When it fails |
| --- | --- | --- |
| `biome` | formatting and lint of TypeScript, JSON and YAML | fixes what it can; re-run, then fix what is left |
| `typecheck` | `tsc --noEmit` over every package | fix the type error; no `any`, no `@ts-ignore` |
| `gitleaks` | secrets in the staged changes | remove the secret and rotate it |
| `no-co-authors` | `Co-Authored-By:` and `Generated with` lines in the commit message | rewrite the message |

`biome` and `typecheck` run the versions in `bun.lock`, so they need `bun install` first. `--no-verify` and `SKIP=` are not the fix: CI runs the same hooks.

## Continuous integration

| Workflow | Purpose | Reproduce locally |
| --- | --- | --- |
| [`quality.yaml`](.github/workflows/quality.yaml) | quality gate: every hook, then the tests | `task lint`, `task test` |
| [`security.yaml`](.github/workflows/security.yaml) | vulnerability and secret scan of the checkout, also daily | `trivy fs --scanners vuln,secret .` |
| [`scorecard.yaml`](.github/workflows/scorecard.yaml) | OpenSSF Scorecard grading of the repository | — |

The `lint` and `test` jobs of `quality` and the `trivy fs` job of `security` are the checks a pull request needs. The daily `security` run can go red with no change of yours: a new CVE was published against a dependency.

## Submitting a change

- Commit subjects are imperative and lowercase, with an optional `area:` prefix (`hub: route by project`); `git log --oneline` is the reference.
- A pull request keeps CI green and updates the documentation it affects in the same change.
- [`renovate.json`](renovate.json) drives dependency updates; Pi packages arrive in a pull request of their own, because the RPC protocol changes between Pi releases.
