<p align="center">
  <img src="docs/images/logo-animated.svg" alt="pi-lot logo" width="160">
</p>

# pi-lot

A single, always-on entry point for [Pi](https://github.com/earendil-works/pi) that routes what you ask to Pi sessions running on your machines.

[![quality](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml/badge.svg)](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Haibread/pi-lot/badge)](https://scorecard.dev/viewer/?uri=github.com/Haibread/pi-lot)

## Description

pi-lot is a hub you talk to from any channel. It answers simple requests itself and hands the rest to `pi --mode rpc` sessions on your workstations, then reports the result back where you asked.

- **One hub, many workstations.** Each workstation runs a small worker service that opens an outbound connection to the hub: no VPN, no open port on the workstation.
- **The hub's LLM only routes.** It has no tool that reads files, runs commands or fetches pages.
- **Sessions work in worktrees.** A session that can write gets a git worktree of its own, never your checkout. Nothing asks before a session runs a command: it can do whatever the worker's user can.
- **Plain Pi.** The hub embeds the Pi SDK; workstations run the `pi` binary they already have.

pi-lot serves one user per instance. It is not a multi-user service.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design and the reasoning behind it.

## Getting started

### Prerequisites

- [mise](https://mise.jdx.dev/getting-started.html), which installs Bun, Pi and the other tools [`mise.toml`](mise.toml) pins
- Pi credentials for a model provider, on the hub's machine and on every workstation: `pi auth` sets them up (see [Pi's providers](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/providers.md))
- `git`, on the hub's machine and on every workstation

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

Run the same steps on every workstation.

### Configuration

Every flag also reads the environment variable listed; a flag wins over its variable. `--help` prints the same list.

**Hub** (`packages/hub/src/main.ts`)

| Variable                     | Flag                    | Required       | Default                   | Description                                                                                                              |
| ---------------------------- | ----------------------- | -------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `PI_LOT_MODEL`               | `--model`               | yes            | —                         | Model of the hub session, as Pi names it: `<provider>/<model id>`                                                        |
| `PI_LOT_HOST`                | `--host`                | no             | `127.0.0.1`               | Address to listen on                                                                                                     |
| `PI_LOT_PORT`                | `--port`                | no             | `8484`                    | Port to listen on                                                                                                        |
| `PI_LOT_PUBLIC_URL`          | `--public-url`          | no             | `http://localhost:<port>` | URL the browser opens; passkeys are bound to its host name, which cannot be an IP address                                |
| `PI_LOT_STATE_DIR`           | `--state-dir`           | no             | `$XDG_STATE_HOME/pi-lot`  | Where the hub keeps its database (passkeys, workstations, sessions, message queues)                                      |
| `PI_LOT_LOG_LEVEL`           | `--log-level`           | no             | `info`                    | `trace`, `debug`, `info`, `warning`, `error` or `fatal`                                                                  |
| `PI_LOT_LOG_FORMAT`          | `--log-format`          | no             | `text`                    | `text` (logfmt) or `json`                                                                                                |
| `PI_LOT_DISCORD_TOKEN`       | —                       | no             | —                         | Token of the Discord bot the hub runs as; environment only. Turns Discord on, with `PI_LOT_DISCORD_OWNER_ID`             |
| `PI_LOT_DISCORD_OWNER_ID`    | `--discord-owner-id`    | with the token | —                         | Your Discord user id: the only user the bot answers                                                                      |
| `PI_LOT_DISCORD_CHANNEL_IDS` | `--discord-channel-ids` | no             | —                         | Comma-separated server channel ids the bot answers you in, besides direct messages                                       |
| `PI_LOT_MISTRAL_API_KEY`     | —                       | no             | —                         | Key of the Mistral API that transcribes voice messages and speaks the replies; environment only. Turns voice messages on |
| `PI_LOT_TRANSCRIPTION_MODEL` | `--transcription-model` | no             | `voxtral-mini-latest`     | Mistral model that transcribes voice messages                                                                            |
| `PI_LOT_SPEECH_MODEL`        | `--speech-model`        | no             | `voxtral-mini-tts-3-0`    | Mistral model that speaks the replies to them                                                                            |
| `PI_LOT_SPEECH_VOICE`        | `--speech-voice`        | no             | `fr_marie_neutral`        | Mistral voice of those replies                                                                                           |
| `PI_LOT_DEV_NO_AUTH`         | `--dev-no-auth`         | no             | off                       | For development: no passkey and no terminal token, see [Without authentication](#without-authentication)                 |
| `PI_LOT_PROVIDER_EXTENSIONS` | `--provider-extension`  | no             | —                         | Comma-separated Pi extensions the hub takes model providers from, and nothing else; repeat the flag for several          |

**Worker** (`packages/worker/src/main.ts`)

| Variable                  | Flag              | Required | Default                            | Description                                                             |
| ------------------------- | ----------------- | -------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `PI_LOT_HUB_URL`          | `--hub-url`       | yes      | —                                  | The hub's worker endpoint, `ws://<host>:<port>/worker` or `wss://…`     |
| `PI_LOT_ALLOWED_DIRS`     | `--allowed-dirs`  | yes      | —                                  | Comma-separated directories sessions may run in                         |
| `PI_LOT_WORKER_NAME`      | `--name`          | no       | the hostname                       | Name the workstation announces                                          |
| `PI_LOT_PI_BIN`           | `--pi-bin`        | no       | `pi`                               | Pi binary to launch                                                     |
| `PI_LOT_WORKER_STATE_DIR` | `--state-dir`     | no       | `$XDG_STATE_HOME/pi-lot-worker`    | Where the workstation keeps its key and database                        |
| `PI_LOT_DRAIN_TIMEOUT`    | `--drain-timeout` | no       | `120`                              | On SIGTERM, seconds running turns get to finish before the worker stops |
| `PI_LOT_WORKTREE_DIR`     | `--worktree-dir`  | no       | `$XDG_CACHE_HOME/pi-lot/worktrees` | Where sessions get their git worktrees                                  |
| `PI_LOT_LOG_LEVEL`        | `--log-level`     | no       | `info`                             | Same as the hub                                                         |
| `PI_LOT_LOG_FORMAT`       | `--log-format`    | no       | `text`                             | Same as the hub                                                         |

**Terminal** (`packages/terminal/src/main.ts`)

| Variable                     | Flag           | Required | Default                                  | Description                                                                    |
| ---------------------------- | -------------- | -------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `PI_LOT_PUBLIC_URL`          | `--public-url` | yes      | —                                        | The hub's address as the browser opens it; `http://` for localhost only        |
| `PI_LOT_TERMINAL_TOKEN_FILE` | `--token-file` | no       | `$XDG_CONFIG_HOME/pi-lot/terminal-token` | File holding the terminal token; refused when others can read it               |
| `PI_LOT_TERMINAL_TOKEN`      | —              | no       | —                                        | The terminal token itself; environment only. Used instead of the file when set |
| `PI_LOT_TERMINAL_NO_TOKEN`   | `--no-token`   | no       | off                                      | Connect with no token, to a hub on this machine run with `--dev-no-auth`       |
| —                            | `--follow-up`  | no       | off                                      | Deliver each line when the session settles, not after its current tool calls   |

The web interface asks for a passkey. A browser only offers passkeys on `localhost` or over `https`: from another machine, either open a tunnel (`ssh -L 8484:127.0.0.1:8484 <hub host>`, then `http://localhost:8484`) or put the hub behind a reverse proxy that terminates TLS.

#### Without authentication

`--dev-no-auth` (`PI_LOT_DEV_NO_AUTH=true`) is for development on a single-user machine, never behind a reverse proxy nor a tunnel: a proxy that sets `Host` to the public URL's, as `proxy_pass http://127.0.0.1:8485` does with a public URL of `http://127.0.0.1:8485`, opens `/terminal` with no token to whoever reaches the proxy. The web interface opens with no passkey and a terminal connects with no token (`pi-lot-terminal --no-token`), so **any program running on this machine can drive the hub, and through it run commands on every approved workstation**. The hub logs a warning at start and the web interface shows **Dev · no sign-in** in its header.

- The hub refuses to start unless it listens on `127.0.0.1` or `::1`, its public URL is `http://localhost:<port>` or `http://127.0.0.1:<port>`, and its state directory is not the default one, so a variable left exported never opens the hub kept there.
- The web interface accepts a `/client` upgrade or an `/auth` request only with the public URL's origin, so a page open in the browser cannot drive the hub; every `/client` and `/terminal` upgrade and every `/auth` request must also name the public URL's host and port in its `Host` header, against DNS rebinding. The page itself, its assets and `/health` are served to any `Host`; the page renders nothing and opens no connection inside a frame, so another page cannot lure clicks onto it.
- `/terminal` still refuses a request that carries an `Origin`, as a browser's does.
- Nothing uses a passkey: registering, signing in, signing out and creating a terminal token are refused or absent.
- Workstations pair as usual: each waits until it is approved in the web interface.

#### A Claude subscription, through pi-claude-bridge

The hub's model can come from a Pi extension that registers a provider, such as [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge), which runs Claude Code as a Pi provider on a Claude subscription. The hub takes the extension's providers and nothing else: it refuses to start when the extension registers a tool, a command, a flag, a shortcut, a renderer or an MCP server, and it never connects the extension's event handlers. The extension's code still runs in the hub's process, with the hub's rights: load only an extension you trust as you would a dependency.

The hub's model then has no tool besides the hub's three because pi-claude-bridge 0.13.0 starts Claude Code with no built-in tool. With an extension loaded, the hub also:

- points `CLAUDE_CONFIG_DIR` at `claude-code` in its state directory, whatever the environment says, so the Claude Code it starts reads none of `~/.claude`: no settings, hooks, plugins, MCP servers or `CLAUDE.md`;
- writes that directory's `settings.json` at every start, with every hook turned off and a deny rule for each built-in tool name Claude Code 2.1.321 publishes, and a few it leaves out; Claude Code says that list is not complete, so the rules do not cover every tool a later Claude Code may add;
- leaves `PI_LOT_DISCORD_TOKEN` and `PI_LOT_MISTRAL_API_KEY` out of the environment Claude Code inherits.

1. Install the version of the extension the hub is checked against. `pi update` may replace it; the hub logs the version it loads, and a warning when it is not 0.13.0:

```sh
pi install npm:pi-claude-bridge@0.13.0
```

2. Sign Claude Code in once in `claude-code` in the hub's state directory (`--state-dir`, `PI_LOT_STATE_DIR`), with `/login`, then quit it. With the default state directory:

```sh
CLAUDE_CONFIG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pi-lot/claude-code" claude
```

Or set `CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token`, in the hub's environment instead. An `ANTHROPIC_API_KEY` in the hub's environment comes before both: Claude Code then bills the API, not the subscription.

3. Start the hub on one of the bridge's models:

```sh
bun packages/hub/src/main.ts --model claude-bridge/claude-sonnet-5-5 --provider-extension ~/.pi/agent/npm/node_modules/pi-claude-bridge
```

The bridge reads its settings from `~/.pi/agent/claude-bridge.json`, the same file as the `pi` you run by hand. By default it puts Claude Code's own `claude_code` system prompt in front of the hub's; `"provider": { "systemPromptPreset": false }` there turns that off, for both.

The hub's conversation reaches the disk: Claude Code writes its transcripts under `claude-code/projects/` in the state directory, and the hub removes those of earlier starts when it starts; the bridge keeps a state file per session under `~/.pi/agent/claude-bridge/sessions/`, with Claude Code's session id, message hashes and the directory, which the hub does not remove.

#### Behind a reverse proxy

- `PI_LOT_PUBLIC_URL` is the address the browser opens, scheme and host exactly as the proxy serves them (a non-default port included). The hub never reads `X-Forwarded-*` headers: it takes the session cookie's `Secure` attribute from this `https://` scheme, and compares the `Origin` header of every `/client` upgrade and of every `/auth` request with this URL's origin. A proxy that rewrites or drops `Origin`, or a public URL that differs from the address in the address bar, makes the hub answer 403.
- `/worker` carries no cookie and no origin check: a workstation proves itself with its key, so the proxy needs no extra rule for it. `/terminal` neither: a terminal proves itself with its token in the `Authorization` header, which the proxy must pass through.
- The hub listens on `127.0.0.1` by default. Keep it there, so the proxy is the only way in.
- The proxy forwards the WebSocket upgrade for `/client`, `/worker` and `/terminal` and leaves `Origin` and `Authorization` alone.

### Usage

These steps take a fresh clone, on one machine, to a message answered by a Pi session, from the web interface and then from the terminal. The hub and the worker each run in a terminal of their own.

1. Make a throwaway repository for the sessions to work in: nothing asks before a session runs a command (see below).

```sh
mkdir -p ~/pilot-demo
```

```sh
git -C ~/pilot-demo init -q -b main
```

```sh
git -C ~/pilot-demo commit -q --allow-empty -m init
```

2. Start the hub, with any model Pi knows and has credentials for:

```sh
bun packages/hub/src/main.ts --model anthropic/claude-sonnet-5-5
```

On its first start it logs a setup link, `http://localhost:8484/#setup=…`.

3. In a second terminal, start a worker that lets sessions run in the throwaway repository:

```sh
bun packages/worker/src/main.ts --hub-url ws://127.0.0.1:8484/worker --allowed-dirs ~/pilot-demo
```

On its first start it creates its key and logs a code such as `83T5-9E1M`.

4. Open the setup link and register a passkey. The link works once; from then on the passkey is the only way in.
5. Under **Needs you**, open **Enrol <hostname>**, check that the code matches the worker's, then **Approve**. **Machines** shows the workstation online; it connects on its own from then on.
6. Open **Chat** and send `List the files of /home/<you>/pilot-demo`, with the directory as an absolute path. The hub replies that it started a session; **Overview** lists it, and **Live** shows its tool calls and messages as they come. A notice tells you when it has finished: ask `What did the session find?`, and the hub answers from its result.
7. Create a terminal token and save it, as steps 1 and 2 of [Terminal](#terminal) say, then talk to the hub from the terminal:

```sh
PI_LOT_PUBLIC_URL=http://localhost:8484 bun packages/terminal/src/main.ts chat
```

Send `Summarise the README of /home/<you>/pilot-demo`: the reply prints under `hub │`, then the notice of the session's end. Ctrl-D quits.

8. List the sessions, then follow one and steer it with a line:

```sh
PI_LOT_PUBLIC_URL=http://localhost:8484 bun packages/terminal/src/main.ts list
```

```sh
PI_LOT_PUBLIC_URL=http://localhost:8484 bun packages/terminal/src/main.ts follow <session>
```

Type `Now count the lines`: the session's tool calls and messages print as they happen, and the turn shows "from the terminal". Ctrl-D quits.

When the chat answers "The hub could not answer this message.", the hub's model has no credentials: run `pi auth` on the hub's machine, then restart the hub. A session that fails at once on the workstation means the same for the workstation's `pi`.

To start over, stop the hub and the worker with Ctrl-C, then delete what they keep, in the default directories, and the throwaway repository with its worktrees:

```sh
rm -rf ~/.local/state/pi-lot ~/.local/state/pi-lot-worker ~/.config/pi-lot/terminal-token
```

```sh
rm -rf ~/pilot-demo ~/.cache/pi-lot/worktrees/pilot-demo
```

The hub has one passkey. When it is lost, stop the hub, delete `hub.db` (with `hub.db-wal` and `hub.db-shm`) from its state directory and start it again: it logs a new setup link, and every workstation waits for your approval again. Revoking a workstation under **Machines** disconnects it and refuses its key from then on.

A session that changes code works on a branch `pi-lot/<session id>` in its own worktree under `PI_LOT_WORKTREE_DIR`. Nothing asks for your approval before a session runs a command: it can push to any branch, delete files and read whatever the worker's user can, inside and outside its worktree. `--allowed-dirs` only bounds the directories a session starts in. Point it at repositories you can afford a session to damage, and protect the branches that matter on the forge (a GitHub ruleset, for instance).

**Overview** shows what needs you, the active sessions with their turn's elapsed time, context use and cost; **Live** follows one session, with its tool calls and messages as they happen, where it runs, how long its turn has run and how much of its context it uses, and sends it a message, delivered as **Steer** (after its current tool calls) or **Follow-up** (when it settles), or aborts it. On a phone the three sections are tabs at the bottom.

### Discord

The hub can answer you on Discord too, as a bot that connects out to Discord: the hub still needs no public address.

1. In the [Discord developer portal](https://discord.com/developers/applications), create an application, then under **Bot** reset its token and turn on **Message Content Intent**.
2. Under **OAuth2 → URL Generator**, tick the `bot` scope and the **View Channels**, **Send Messages**, **Attach Files** and **Read Message History** permissions, open the URL it gives and add the bot to a server of yours. A private server with only you in it keeps the bot's channels yours.
3. In Discord, turn on **Settings → Advanced → Developer Mode**, then right-click your name and **Copy User ID**.
4. Put the token in the hub's environment, typed at a prompt that does not echo it, so it stays out of your shell history (bash or zsh):

```sh
read -rs PI_LOT_DISCORD_TOKEN && export PI_LOT_DISCORD_TOKEN
```

5. Start the hub with your id:

```sh
bun packages/hub/src/main.ts --model anthropic/claude-sonnet-5-5 --discord-owner-id <your user id>
```

Write to the bot in a direct message: it answers there. To use a server channel too, list its id (**Copy Channel ID**) in `PI_LOT_DISCORD_CHANNEL_IDS`; replies show to everyone who can read that channel. The bot ignores everyone else, and you in any other channel, without a reply. A session you start from a server channel gets a thread there: its notices and result appear in it, and what you write in the thread goes to that session directly, also after the hub restarts (a direct message holds no threads, so sessions started there have none). Other notices go to the channel you last wrote in.

If Discord cannot be reached when the hub starts, the hub keeps running and retries with a growing delay; the web interface shows a notice while Discord is down.

#### Voice messages

With a [Mistral API key](https://console.mistral.ai/api-keys) in the hub's environment, the hub reads the voice messages you send the bot, as you would type them:

```sh
read -rs PI_LOT_MISTRAL_API_KEY && export PI_LOT_MISTRAL_API_KEY
```

The hub fetches the audio, has Mistral transcribe it, shows you what it heard and answers it as your message, marked `(transcribed)` in the conversation. The reply comes as text with a short spoken version attached as `reply.mp3`: the first sentences, read without code, links or formatting. A voice message is read up to 5 minutes or 5 MB, one per message. Without the key, a voice message gets a notice that voice is off. In a session's thread a voice message is not read: the session takes text.

Mistral receives the audio of your voice messages and the text of the replies it speaks, under [its terms](https://mistral.ai/terms); see [ADR 0002](docs/adr/0002-transcribe-and-speak-voice-messages-through-mistral.md).

### Terminal

At a workstation, the terminal client talks to the hub, and follows a session and sends it messages, without a browser. It cannot enrol workstations, or change passkeys or terminal tokens.

1. Under **Machines → Terminals**, **Create a token**, name it after the machine, and confirm with your passkey: each confirmation creates one token. The token is shown once.
2. Save it on the workstation, typed at a prompt that does not echo it, in a file only you can read (bash or zsh):

```sh
mkdir -p ~/.config/pi-lot
```

```sh
(umask 077 && read -rs token && printf '%s\n' "$token" > ~/.config/pi-lot/terminal-token)
```

3. Talk to the hub, list the sessions, or follow one:

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts chat
```

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts list
```

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts follow <session>
```

`chat` sends each line you type to the hub, as the web chat does, and prints its replies under a `hub │` margin, its queue position and its notices, among them the end of the sessions it starts; Ctrl-D quits. `follow` prints the session's tool calls and messages as they happen, and sends each line you type as a steer, or as a follow-up with `--follow-up`; Ctrl-D quits. A turn your message starts or steers is marked "from the terminal", there, in **Live** and on **Overview**. Session output and the hub's replies are printed with their control characters as codes, under a `│` margin.

**Machines → Terminals** lists each token with when it was created and last used, and whether its terminal is connected. **Revoke…** disconnects it at once and refuses the token from then on; create a new one to connect again. The client does not reconnect after the hub restarts: run it again.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The direction of the project is in [ROADMAP.md](ROADMAP.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).
