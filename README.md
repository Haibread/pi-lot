<p align="center">
  <img src="docs/images/logo-animated.svg" alt="pi-lot logo" width="160">
</p>

# pi-lot

A single, always-on entry point for [Pi](https://github.com/earendil-works/pi) that routes what you ask to Pi sessions running on your machines.

[![quality](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml/badge.svg)](https://github.com/Haibread/pi-lot/actions/workflows/quality.yaml) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Haibread/pi-lot/badge)](https://scorecard.dev/viewer/?uri=github.com/Haibread/pi-lot)

## Description

pi-lot is a hub you talk to from any channel. It answers simple requests itself and hands the rest to `pi --mode rpc` sessions on your workstations, then reports the result back where you asked.

- **One hub, many workstations.** Each workstation runs a small worker service that opens an outbound connection to the hub: no VPN, no open port on the workstation.
- **The hub's LLM only routes.** It has no tool that reads files, runs commands or fetches pages, and it never answers an approval.
- **Sessions work in worktrees, and risky commands wait for you.** A session that can write gets a git worktree of its own, never your checkout; a push to a protected branch waits until you approve it in the web interface or on Discord.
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

| Variable                     | Flag                    | Required       | Default                            | Description                                                                                                              |
| ---------------------------- | ----------------------- | -------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `PI_LOT_MODEL`               | `--model`               | yes            | —                                  | Model of the hub session, as Pi names it: `<provider>/<model id>`                                                        |
| `PI_LOT_HOST`                | `--host`                | no             | `127.0.0.1`                        | Address to listen on                                                                                                     |
| `PI_LOT_PORT`                | `--port`                | no             | `8484`                             | Port to listen on                                                                                                        |
| `PI_LOT_PUBLIC_URL`          | `--public-url`          | no             | `http://localhost:<port>`          | URL the browser opens; passkeys are bound to its host name, which cannot be an IP address                                |
| `PI_LOT_STATE_DIR`           | `--state-dir`           | no             | `$XDG_STATE_HOME/pi-lot`           | Where the hub keeps its database (passkeys, workstations, sessions, message queues)                                      |
| `PI_LOT_CONFIG_FILE`         | `--config-file`         | no             | `$XDG_CONFIG_HOME/pi-lot/hub.yaml` | The hub's projects, budget, quiet hours, archive retention, session rotation, waiting requests and backup                |
| `PI_LOT_MEMORY_DIR`          | `--memory-dir`          | no             | the config file's directory        | Git repository of the hub's rules and notes, created when missing                                                        |
| `PI_LOT_LOG_LEVEL`           | `--log-level`           | no             | `info`                             | `trace`, `debug`, `info`, `warning`, `error` or `fatal`                                                                  |
| `PI_LOT_LOG_FORMAT`          | `--log-format`          | no             | `text`                             | `text` (logfmt) or `json`                                                                                                |
| `PI_LOT_DISCORD_TOKEN`       | —                       | no             | —                                  | Token of the Discord bot the hub runs as; environment only. Turns Discord on, with `PI_LOT_DISCORD_OWNER_ID`             |
| `PI_LOT_DISCORD_OWNER_ID`    | `--discord-owner-id`    | with the token | —                                  | Your Discord user id: the only user the bot answers                                                                      |
| `PI_LOT_DISCORD_CHANNEL_IDS` | `--discord-channel-ids` | no             | —                                  | Comma-separated server channel ids the bot answers you in, besides direct messages                                       |
| `PI_LOT_MISTRAL_API_KEY`     | —                       | no             | —                                  | Key of the Mistral API that transcribes voice messages and speaks the replies; environment only. Turns voice messages on |
| `PI_LOT_TRANSCRIPTION_MODEL` | `--transcription-model` | no             | `voxtral-mini-latest`              | Mistral model that transcribes voice messages                                                                            |
| `PI_LOT_SPEECH_MODEL`        | `--speech-model`        | no             | `voxtral-mini-tts-3-0`             | Mistral model that speaks the replies to them                                                                            |
| `PI_LOT_SPEECH_VOICE`        | `--speech-voice`        | no             | `fr_marie_neutral`                 | Mistral voice of those replies                                                                                           |

**Worker** (`packages/worker/src/main.ts`)

| Variable                  | Flag              | Required | Default                            | Description                                                             |
| ------------------------- | ----------------- | -------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `PI_LOT_HUB_URL`          | `--hub-url`       | yes      | —                                  | The hub's worker endpoint, `ws://<host>:<port>/worker` or `wss://…`     |
| `PI_LOT_ALLOWED_DIRS`     | `--allowed-dirs`  | yes      | —                                  | Comma-separated directories sessions may run in                         |
| `PI_LOT_WORKER_NAME`      | `--name`          | no       | the hostname                       | Name the workstation announces                                          |
| `PI_LOT_PI_BIN`           | `--pi-bin`        | no       | `pi`                               | Pi binary to launch                                                     |
| `PI_LOT_WORKER_STATE_DIR` | `--state-dir`     | no       | `$XDG_STATE_HOME/pi-lot-worker`    | Where the workstation keeps its key, database and `pi` wrapper          |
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
| —                            | `--follow-up`  | no       | off                                      | Deliver each line when the session settles, not after its current tool calls   |

**Projects, limits, rules and notes** (`hub.yaml`, `RULES.md`, `RULES.accepted.md`, `notes/`)

`hub.yaml` declares the projects the hub routes to, and optionally a daily budget, session limits, quiet hours, how long the archive keeps the conversation, when the hub starts a new LLM session how long a request waits for an offline workstation and an encrypted daily backup. Without it, the hub knows no project and starts sessions in the directories it is given.

```yaml
projects:
  - name: pi-lot
    description: the hub and its workers
    keywords: [hub, routing]
    repository: https://github.com/Haibread/pi-lot
    path: /home/me/git/pi-lot
    workstations: [laptop, desktop]
    baseBranch: main
    offline: fallback
```

| Key            | Required | Description                                                                                         |
| -------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `name`         | yes      | How the hub and you refer to the project                                                            |
| `path`         | yes      | Absolute directory of the project, the same on each of its workstations                             |
| `workstations` | yes      | Preferred workstations, first choice first                                                          |
| `description`  | no       | What the project is, for the hub to recognise a request about it                                    |
| `keywords`     | no       | Words that point to the project                                                                     |
| `repository`   | no       | The project's repository URL                                                                        |
| `baseBranch`   | no       | Branch a session's worktree is cut from (default: the remote's default branch)                      |
| `offline`      | no       | `fallback` (default) takes the next online workstation of the list; `refuse` only runs on the first |

**Daily budget, session limits and quiet hours**

```yaml
timezone: Europe/Paris
budget:
  daily: 20
sessions:
  perWorkstation: 3
  total: 8
quietHours:
  from: "22:00"
  to: "07:00"
```

| Key                       | Description                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `timezone`                | IANA zone the day and the quiet hours are read in; required with `budget` or `quietHours`               |
| `budget.daily`            | Dollars a day: once the day's spend reaches it, the hub refuses to start a session until local midnight |
| `sessions.perWorkstation` | Most sessions starting or running at once on one workstation                                            |
| `sessions.total`          | Most sessions starting or running at once, over all workstations                                        |
| `quietHours`              | `from` and `to`, `HH:MM`, 24-hour; the window may cross midnight                                        |

The hub adds up what sessions cost per local day. Past the budget, or when the session limits are reached, `create_session` is refused by the hub's code with the reason, which the hub relays; a session waiting for a message does not count against the limits, and messages to sessions are not refused. During quiet hours the hub holds its notices (a finished session, a full queue, a channel that is down) and delivers them in order when they end; approvals are never held, so an approval request still reaches you at night. Held notices live in memory: a restart drops them. The header and **Overview** show the day's spend against the budget and whether quiet hours are on. `/reload` reads these keys again.

**Status**

```sh
bun packages/hub/src/main.ts status
```

prints the workstations (state, active sessions, queue sizes), the sessions, the approvals waiting, the requests waiting for a workstation, each workstation's grants, the session limits and the day's spend of the hub running with the same state directory (`--state-dir`, or `PI_LOT_STATE_DIR`). It asks through `hub.sock` in that directory, a Unix socket only your account can open: nothing is reachable from the network.

**Recovering access**

```sh
bun packages/hub/src/main.ts recover
```

asks the running hub, through the same `hub.sock`, for a one-time link valid fifteen minutes, and prints it. Open it and register a new passkey: every browser is signed out, every terminal token is revoked, the other passkeys stay registered, and you remove the lost one under **Machines**. Only an account that can open the socket on the hub's machine gets such a link.

**Archive**

```yaml
archive:
  retentionDays: 30
```

The hub keeps your messages, its replies and notices, and every session's result, and its LLM searches them by word with `search_archive` when you refer to something earlier. Entries older than `archive.retentionDays` (a whole number of days, 90 by default, at most 3650) are deleted, on start-up, every hour and on `/reload`. The last 200 entries of the conversation are what the web interface shows when it connects. Under each reply of the hub in the chat, a thumbs up or down rates it, a second click on the same thumb withdraws the rating, and a rated reply takes an optional comment; `status` prints how many up and down you gave over the last seven days. A rating stays with the reply for as long as the archive keeps it.

**Rotation**

```yaml
rotation:
  idleHours: 4
  contextPercent: 50
```

The hub's LLM session lives in memory and grows with every message. The hub replaces it with a new one after `rotation.idleHours` without a message from you (4 by default, a fraction allowed, at most 720; a workstation's events do not count), after a turn that leaves its context at `rotation.contextPercent` of the model's window or more (a whole number from 10 to 95, 50 by default), and when you send `/new`. A restart starts a new session too. The conversation goes on for you: the new session's first message carries a hand-over the hub's code builds, with a summary the previous session writes for it and your last exchanges with the hub, both cut to a bounded size, on top of the state and the notes every message carries. A rotation never interrupts a turn: it waits for the current one to end. The hub tells you of each one in a notice. `/reload` reads these keys again.

**Offline workstations**

```yaml
waiting:
  hours: 24
```

A request can need a workstation that is offline: the one you named with `@<workstation>`, the first of a project under `offline: refuse`, every workstation of a project, or the one a request without a project names. The hub's LLM only says whether the work can wait. Work that can wait is kept in the hub's database, and the hub's code starts it as soon as one of those workstations is back; you get a notice when it starts waiting and when it starts. Urgent work does not wait: the hub tells you the workstation is offline and offers another workstation of the project when one is online, or to wait. A request waits at most `waiting.hours` (24 by default, a fraction allowed, at most 720), then is dropped with a notice; at most 20 wait at once. The session limits and the daily budget apply when it starts, not when it starts waiting: a request whose workstation is back while they refuse it is held, with a notice, and starts once they allow it. **Overview** lists the waiting requests, each with **Cancel**, and `status` prints them; they survive a hub restart. `/reload` reads this key again.

**Backup**

```yaml
backup:
  directory: /home/me/backups/pi-lot
  recipient: age1…
  keep: 14
```

Once a day, the hub copies its database, encrypts the copy for the [age](https://age-encryption.org) public key `backup.recipient` and writes it to `backup.directory` as `hub-<date>.db.age` (date in UTC), readable by your account only. The private key stays with you, never on the hub's machine, and the hub never writes an unencrypted copy to the disk: the snapshot is taken and encrypted in memory. The hub keeps the newest `backup.keep` files (7 by default, at most 3650) and deletes the older ones; you synchronise the directory yourself. A backup runs at start-up and on `/reload` when none is a day old, then every day; a failed one is retried every hour, and the hub tells you of it in a notice, once until one succeeds. `pi-lot-hub status` prints the time of the last successful backup. Without a `backup` key, the hub makes none.

Generate the key pair on a machine you trust with `age-keygen -o key.txt`: its output names the public key to put in `hub.yaml`, and `key.txt` is the private key to keep off the hub.

To restore, stop the hub, then decrypt a backup into its state directory:

```sh
age -d -i key.txt hub-2026-11-28.db.age > ~/.local/state/pi-lot/hub.db
```

Remove `hub.db-wal` and `hub.db-shm` from that directory first when they exist, then start the hub.

`RULES.md`, in the memory directory, replaces the hub's built-in system prompt; the rules you accepted from the hub, in `RULES.accepted.md` beside it, follow it, or follow the built-in prompt when there is no `RULES.md`. Send `/reload` in the chat to read `hub.yaml`, the rules and `policy.yaml` again: an invalid file is reported and the previous configuration stays.

The memory directory is a git repository the hub creates on its first start when it is not one already. The hub keeps notes there: `notes/hub.md` for itself and `notes/projects/<project>.md` per project. It writes them as it learns how you work, tells you in one line with the commit of each change, and shows its own note and those of the projects a message names to its LLM. `git log` and `git show` in that directory show every change. You can edit the notes, both rule files and `policy.yaml` by hand: the hub commits your edits as `record the owner's changes` when it starts, on `/reload` and before each of its own writes. It commits `RULES.md`, `RULES.accepted.md`, `policy.yaml`, `notes/` and `hub.yaml` when it lives there, nothing else in the directory, with the identity `pi-lot hub`, without your global git configuration, and without running any hook, fsmonitor, filter or signing program the repository configures: its commits are unsigned. A git command that takes more than five seconds is stopped. When the repository cannot be used (git missing, a lock left by a crash), the hub logs the error and starts anyway: it reads the notes, and refuses to write a note or a rule until the repository is fixed.

The hub never writes `RULES.md`, and adds a rule only when you accept it. When you ask for a lasting rule, it proposes the text, at most 400 characters, which you get word for word with an id:

```text
The hub proposes a rule (3f9a1c):
> Answer in French.
Send "/rule accept 3f9a1c" to add it, or "/rule reject 3f9a1c".
```

`/rule accept <id>` adds it at the end of `RULES.accepted.md`, commits it and applies it from the next message; `/rule reject <id>` drops it; `/rule` shows each waiting one again in full. The hub's code reads these commands, never its LLM. Proposals that wait are lost when the hub restarts.

**Changing the configuration by asking the hub**

Ask the hub to change a section of `hub.yaml` (`budget`, `sessions`, `quietHours`, `archive`, `rotation`, `waiting`, `timezone`, `backup`), to add, change or remove a project, to change an entry of `policy.yaml`, to revoke a grant, or to cancel a waiting request. Its LLM only proposes the change: the hub's code checks it, then shows you the exact diff with an id. On Discord the proposal is a message with the diff and an **Apply** button; in a terminal, `apply <id>` shows it and applies it once you type `yes` (see [Terminal](#terminal)). Nothing changes until you click, and the click names the hash of the diff it showed: a button from a proposal that is no longer pending does nothing, and when the file changed since the proposal (you edited it by hand), the click is refused and the hub proposes again if you ask.

On the click, the hub rewrites the file, keeping your comments and layout outside the lines it changes, commits it in the memory directory when the file lives there, then reloads as `/reload` does. A file that would not load is put back as it was. Every change applied is kept in the hub's database with when it was applied, from which channel, and its diff. "Undo the last change" makes the hub propose the change that reverses it, to apply the same way; a revoked grant has no undo, it comes back when you allow that rule again. At most five proposals wait at once, a sixth drops the oldest, and the ones waiting are lost when the hub restarts.

A change that widens what sessions can do is refused: a policy that asks less (a branch no longer protected, a rule removed or no longer sensitive, a project moved away from a directory its stricter entry covered), another backup recipient, or accepting a workstation. Make those yourself, in the file or in the web interface.

To check that a change to `RULES.md` or to the model did not make the routing worse, replay the cases of [`packages/hub/evals/routing.yaml`](packages/hub/evals/routing.yaml) against the hub's agent. Each case holds a message, the workstations, projects and sessions the hub shows, and the first decision expected: the tool (`create_session`, `send_to_session`, `abort_session`, or `none` when the hub should answer or ask) and the arguments that must match. The run uses the real model, so it costs tokens, and fake workstations, so none of yours is touched:

```sh
PI_LOT_MODEL=<provider/id> task eval -- --rules-dir <memory directory>
```

The model's credentials come from the environment, as for the hub. `--rules-dir` replays with your `RULES.md` and accepted rules instead of the built-in ones, `--only <text>` runs the cases whose id contains the text, and `--cases <file>` takes another case file. The report lists each case as `PASS` or `FAIL` with what differed, and the command exits with 1 when one fails.

**Workstation policy** (`policy.yaml`)

`policy.yaml`, in the memory directory, says which commands of a session wait for your approval. Without it, every workstation asks before a push to `main` or `master`, once at a time. Each scope adjusts the one above it: the built-in policy, then `base`, then the workstation's entry, then the entry of the project (declared in `hub.yaml`) whose directory the session was asked to run in. `push` fields replace the wider scope's; `rules` merge by id, a rule with an id already there replacing it.

```yaml
base:
  push:
    branches: [main, master] # a push to one of these asks
    sensitive: true # offers Once only, never For this session or Always
  rules:
    - id: docker
      command: docker # the words a shell command must hold in order
      description: run docker
workstations:
  laptop:
    push:
      branches: [main, master, release]
projects:
  infra:
    rules:
      - id: terraform-apply
        command: terraform apply
        sensitive: true
```

A rule's `description` defaults to its command and `sensitive` to `false`. A command matches a shell segment that holds its first word as a program name or path, followed by its other words: `docker` matches `sudo docker run`, and `terraform apply` does not match `terraform -chdir=x apply`.

The hub pushes the policy to each workstation when it connects and after each `/reload`, versioned by the commit of `policy.yaml`. A change that only hardens applies at once. A change that loosens (a branch no longer protected, a rule removed, narrowed or no longer sensitive) waits under **Needs you**: its sheet lists what loosens and what the same change already applied, and **Loosen the policy of <workstation>** applies it after your passkey, asked again for each loosening. Until then, the workstation keeps its policy; to drop the change, edit `policy.yaml` again. A workstation compares policies with its own directories resolved through their symbolic links, and refuses a loosening that does not carry your approval of that change; you get a notice, and the change then waits under **Needs you**. A worker whose stored policy cannot be read does not start: delete the `policy` row of its `worker.db` to start it from the built-in policy, which the hub then hardens again. Changing a rule's command or sensitivity, or removing it, ends the grants given for it.

You can also ask the hub to make a change for you. It shows the exact diff with a button that applies it. When the change widens what agents can do, the button is replaced by a link to the web page. That covers loosening the policy, changing the backup's recipient, accepting a workstation (give it the code the workstation shows), creating a terminal token and removing a passkey. On that page, **Apply with your passkey** applies the change. A loosened policy then reaches the connected workstations at once, and a new terminal token is shown there once. Adding a passkey is done under **Machines**, in the browser that will hold it.

The web interface asks for a passkey. A browser only offers passkeys on `localhost` or over `https`: from another machine, either open a tunnel (`ssh -L 8484:127.0.0.1:8484 <hub host>`, then `http://localhost:8484`) or put the hub behind a reverse proxy that terminates TLS.

#### Behind a reverse proxy

[`deploy/Caddyfile`](deploy/Caddyfile) is the whole proxy configuration: the web interface, `/client` (the browser's WebSocket), `/worker` (the workstations' WebSocket) and `/terminal` (the terminal client's WebSocket) share one site, and Caddy obtains its certificate and upgrades WebSockets by itself.

```sh
PI_LOT_SITE=pilot.example.com PI_LOT_UPSTREAM=127.0.0.1:8484 caddy run --config deploy/Caddyfile --adapter caddyfile
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/hub/src/main.ts --model anthropic/claude-sonnet-5-5
PI_LOT_HUB_URL=wss://pilot.example.com/worker bun packages/worker/src/main.ts  # on each workstation
```

- `PI_LOT_PUBLIC_URL` is the address the browser opens, scheme and host exactly as the proxy serves them (a non-default port included). The hub never reads `X-Forwarded-*` headers: it takes the session cookie's `Secure` attribute from this `https://` scheme, and compares the `Origin` header of every `/client` upgrade and of every `/auth` request with this URL's origin. A proxy that rewrites or drops `Origin`, or a public URL that differs from the address in the address bar, makes the hub answer 403.
- `/worker` carries no cookie and no origin check: a workstation proves itself with its key, so the proxy needs no extra rule for it. `/terminal` neither: a terminal proves itself with its token in the `Authorization` header, which the proxy must pass through.
- The hub listens on `127.0.0.1` by default. Keep it there, so the proxy is the only way in.
- Another proxy has to forward the WebSocket upgrade for `/client`, `/worker` and `/terminal` and leave `Origin` and `Authorization` alone; Caddy does both with `reverse_proxy` alone.

### Usage

Start the hub:

```sh
bun packages/hub/src/main.ts --model anthropic/claude-sonnet-5-5
```

Start a worker on a workstation:

```sh
bun packages/worker/src/main.ts --hub-url ws://127.0.0.1:8484/worker --allowed-dirs ~/git
```

On its first start, the hub logs a setup link, `http://localhost:8484/#setup=…`. Open it and register a passkey: that link works once, and from then on passkeys are the only way in. Register a second one, on another device or a security key, with **Add a passkey** under **Machines**: adding or removing a passkey first asks for one already registered. Removing a passkey signs out the browsers it signed in and revokes the terminal tokens created with it, and the last one cannot be removed. When none is left, see [recovering access](#recovering-access).

On its first start, the worker creates its key and logs a code such as `83T5-9E1M`. The web interface shows the same workstation waiting, with its code: check the two match, then approve it. It joins at once, and connects on its own from then on. **Machines** in the web interface lists the enrolled ones; revoking one disconnects it and refuses its key from then on.

Open <http://localhost:8484>, sign in, open **Chat** and ask something about a repository under an allowed directory, for example "summarise the README of ~/git/pi-lot". The hub starts a Pi session on the workstation, and announces when it finishes; ask the hub what the session found.

Start a message with `@<workstation>`, as in `@desktop run the tests of pi-lot`, to hold it to that workstation: the hub's code refuses any session started or messaged elsewhere for that message.

A session that changes code works on a branch `pi-lot/<session id>` in its own worktree under `PI_LOT_WORKTREE_DIR`; its pushes to that branch go through. When it tries to push to a protected branch (`main` or `master` unless `policy.yaml` says otherwise) or runs a command a rule of `policy.yaml` names, the command waits under **Needs you**, and **Approvals** shows it in full, with the workstation, the directory and the rule it matched: **Run once** lets it through, **Deny** or Esc blocks it, and Enter never approves. The same buttons appear on Discord when you last wrote from there.

A rule that is not sensitive also offers **For this session** and **Always**. **Machines** lists these grants per workstation, with the rule, the scope and when it was given; **Revoke** takes one back at once, or when the workstation reconnects if it is offline. Always grants survive a worker restart; session grants end with their session.

**Overview** shows what needs you, the active sessions with their turn's elapsed time, context use and cost; **Live** follows one session, with its tool calls and messages as they happen, the files it changed with their line counts, how long its turn has run and how much of its context it uses, and sends it a message, delivered as **Steer** (after its current tool calls) or **Follow-up** (when it settles), or aborts it. On a phone the four sections are tabs at the bottom.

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

Write to the bot in a direct message: it answers there. To use a server channel too, list its id (**Copy Channel ID**) in `PI_LOT_DISCORD_CHANNEL_IDS`; replies and approvals show to everyone who can read that channel. The bot ignores everyone else, and you in any other channel, without a reply. A session you start from a server channel gets a thread there: its notices and result appear in it, and what you write in the thread goes to that session directly, also after the hub restarts (a direct message holds no threads, so sessions started there have none). Other notices and approvals go to the channel you last wrote in; an approval raised while you were elsewhere shows when you next write there. An approval shows the command with a button per answer; a command too long for a Discord message is answered in the web interface.

If Discord cannot be reached when the hub starts, the hub keeps running and retries with a growing delay; the web interface shows a notice while Discord is down.

#### Voice messages

With a [Mistral API key](https://console.mistral.ai/api-keys) in the hub's environment, the hub reads the voice messages you send the bot, as you would type them:

```sh
read -rs PI_LOT_MISTRAL_API_KEY && export PI_LOT_MISTRAL_API_KEY
```

The hub fetches the audio, has Mistral transcribe it, shows you what it heard and answers it as your message, marked `(transcribed)` in the conversation. The reply comes as text with a short spoken version attached as `reply.mp3`: the first sentences, read without code, links or formatting. A voice message is read up to 5 minutes or 5 MB, one per message, and a transcript is never read as a command (`/reload`, `/new`, `/rule`, `@<workstation>`). Without the key, a voice message gets a notice that voice is off. In a session's thread a voice message is not read: the session takes text.

Mistral receives the audio of your voice messages and the text of the replies it speaks, under [its terms](https://mistral.ai/terms); see [ADR 0002](docs/adr/0002-transcribe-and-speak-voice-messages-through-mistral.md).

### Terminal

At a workstation, the terminal client follows a session and sends it messages, and applies the changes the hub proposes, without a browser. It cannot answer approvals, enrol workstations, change passkeys or terminal tokens, or apply a change that widens what sessions can do.

1. Under **Machines → Terminals**, **Create a token**, name it after the machine, and confirm with your passkey: each confirmation creates one token. The token is shown once, and is bound to that passkey: removing the passkey revokes it.
2. Save it on the workstation, typed at a prompt that does not echo it, in a file only you can read (bash or zsh):

```sh
mkdir -p ~/.config/pi-lot
```

```sh
(umask 077 && read -rs token && printf '%s\n' "$token" > ~/.config/pi-lot/terminal-token)
```

3. List the sessions, then follow one:

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts list
```

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts follow <session>
```

`follow` prints the session's tool calls and messages as they happen, and sends each line you type as a steer, or as a follow-up with `--follow-up`; Ctrl-D quits. A turn your message starts or steers is marked "from the terminal", there, in **Live** and on **Overview**. An approval shows as a line pointing to the web interface or Discord. Session output is printed with its control characters as codes, under a `│` margin.

`proposals` prints the changes the hub proposes, each with its id and diff. `apply <id>` prints one and applies it once you type `yes`; anything else leaves it waiting:

```sh
PI_LOT_PUBLIC_URL=https://pilot.example.com bun packages/terminal/src/main.ts apply <proposal>
```

**Machines → Terminals** lists each token with when it was created and last used, and whether its terminal is connected. **Revoke…** disconnects it at once and refuses the token from then on; create a new one to connect again. The client does not reconnect after the hub restarts: run it again.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).
