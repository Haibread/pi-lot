# pi-lot

A single, always-on entry point for [Pi](https://github.com/earendil-works/pi) that routes what you ask to Pi sessions running on your machines.

[![quality](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml/badge.svg)](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Haibread/pi-lot/badge)](https://scorecard.dev/viewer/?uri=github.com/Haibread/pi-lot)

## Description

pi-lot is a hub you talk to from any channel. It answers simple requests itself and hands the rest to `pi --mode rpc` sessions on your workstations, then reports the result back where you asked.

- **One hub, many workstations.** Each workstation runs a small worker service that opens an outbound connection to the hub: no VPN, no open port on the workstation.
- **The hub's LLM never approves anything.** Approval answers travel from the channel to the workstation without passing through a model.
- **Plain Pi.** The hub embeds the Pi SDK; workstations run the `pi` binary they already have.

pi-lot serves one user per instance. It is not a multi-user service.

## Getting started

### Prerequisites

- [mise](https://mise.jdx.dev/getting-started.html), which installs Bun and the other tools [`mise.toml`](mise.toml) pins

### Installation

```sh
git clone https://github.com/Haibread/pi-lot.git
```

```sh
cd pi-lot
```

```sh
mise trust
```

```sh
mise install
```

```sh
bun install --frozen-lockfile
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).
