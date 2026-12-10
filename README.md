<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="3raid" height="72">
  </picture>
</p>
<p align="center"><a href="https://dvnclabs.github.io/braid/">dvnclabs.github.io/braid</a></p>

**Efficient session manager.** braid saves every Claude Code, Codex and Antigravity CLI session as it happens, in the project it runs in, as plain files you can read and search. You can go back to any turn and continue it in a new window, in Claude Code, Codex or Antigravity CLI.

> **v0.7, for Claude Code, Codex and Antigravity CLI.** Sessions are kept in each project's `.braid` folder, one compressed, self-contained file each, and nothing leaves your machine. Version 0.1 kept them in a git repository of braid's own and could share them through a code repository's remote; that design is on the [`git-sharing`](https://github.com/dvnclabs/braid/tree/git-sharing) branch. See [Status of v0.7](docs/design.md#status-of-v07).

## Install

You need Node 22 or later, or [bun](https://bun.sh), and git. When the `node` on PATH is older, braid runs a Node 22 or later that nvm, fnm, volta or Homebrew installed, or the one `BRAID_NODE` names. In Claude Code:

```
/plugin marketplace add dvnclabs/braid
/plugin install braid@braid
/braid:init
```

`/braid:init` installs the `braid` command and braid's part of the status line, and saves the conversation you run it in, from its first turn. From then on braid saves every session after each turn. `braid save --all` saves the project's sessions from before then: every Claude Code, Codex and Antigravity CLI session on the machine that ran in the project, in any of its worktrees. braid init also moves conversations braid 0.1 kept in `~/.braid` into the projects they ran in.

When Codex is on the machine, `braid init` also adds braid's hooks to `~/.codex/hooks.json`, so braid saves Codex sessions the same way. Codex runs a new hook only once you trust it: open `/hooks` in Codex once and trust braid's four. When Antigravity CLI (`agy`) is on the machine, `braid init` also adds braid's hooks to `~/.gemini/config/hooks.json`, as an entry named `braid` next to any others, which `/hooks` in agy lists. If you install agy later, run `braid init` again to add them. `braid init --undo` takes them out of both. Without Claude Code, clone this repository and run `sh bin/braid init` in a terminal.

## Where sessions are kept

```
<project>/.braid/
  .gitignore              *   (git does not see the folder; no file of your project changes)
  sessions/<id>.jsonl.gz  the session in ATXF, one record per line, gzip-compressed, appended after each turn
  sessions/<id>.json      its state: where saving stopped, its title, its newest turn, the worktree it ran in, what it was forked from
  blobs/<sha256>.<ext>    each image a session shows its model, kept once, as its bytes; the records name it
```

A project is a git repository's main checkout, so every worktree of it saves into the same folder, and deleting a worktree keeps its sessions. Outside any repository, a session is kept in the `.braid` folder of the folder it started in. Each file holds a whole session: a fork, or a copy made with `/branch`, is saved as a session of its own, with the history it was made from. The files are [ATXF](https://github.com/leostera/atxf), an open format for agent transcripts, and every line keeps what the agent wrote, byte for byte, with each image named by the blob that keeps it; a fork puts the images back. Each save appends one gzip member, so nothing written is ever rewritten, and any gzip reader reads a file whole: `zcat`, `zgrep`, `gzip -dc <file> | jq`, Python's `gzip`, a browser. A session takes about a third of its transcript's size, and one full of screenshots less. A session saved before 0.6.2 holds its images in its records; when it next ends, braid writes it again with them in `blobs/`, and `braid repack --all` does so for every session of a project.

## Use

Work with Claude Code, Codex or Antigravity CLI as usual. In Claude Code, the status line shows the session braid is saving and what it is about:

```
braid · 5b0e2c1a.12 · Webhook retries
```

| | |
|---|---|
| `5b0e2c1a.12` | this session, at its twelfth turn |
| `Webhook retries` | what it is about: the name you gave it with `/rename`, else Claude Code's title for it, else its first prompt |
| `⚠ braid verify` | the last check of this session found a problem: run `braid verify` |

**Go back.** Every turn has a name, `<session>.<n>`: a prompt you typed and everything the agent did until it stopped is one turn. `braid log` lists them, with what each did:

```
$ braid log
5b0e2c1a.1    Plan the cache.
5b0e2c1a.2    Write the cache.  (2 files edited, 2 tool calls)
5b0e2c1a.3    Thanks.
```

`/braid:fork 5b0e2c1a.2`, or `.2` for the session you are in, gives you the command to continue the conversation from the end of that turn, in a new window. The fork's file holds turns 1 and 2 too, so it continues the numbering: its first new turn is `.3`. In place of the id, the name you gave a session with `/rename` works too, as in `cache-work.2`. A prompt, last, is the fork's first message, however long: `braid fork .2 "try a TTL cache instead"`. `/braid:fork` alone branches the conversation as it is now, and `braid log --records` lists every record under its turn.

**Claude Code and Codex.** A session is braid's own, whichever agent wrote it, and it continues in either. `braid fork --to codex` writes this conversation, or `braid fork <session> --to codex` another, as a new Codex session, and gives you `cd <dir> && codex resume <id>`. `braid fork <session> --to claude-code` writes a Codex or Antigravity CLI session as a new Claude Code session; a fork continues in the agent you ask from, unless you name another. Asking for the same fork again gives back the session it wrote, and `--new` writes another. Each agent gets the conversation as the other's model read it: messages, tool calls and their results. Reasoning stays behind, since only the provider that wrote it can read it back, and so does each agent's own bookkeeping, so a session that goes to the other agent and back keeps the conversation without those.

**Antigravity CLI.** `braid fork <session> --to antigravity` (or `--to agy`) continues any session in agy, from its end or the end of any turn, and gives you `cd <dir> && agy --conversation <id>`. agy resumes a conversation from its own store, protobuf steps in SQLite. A session agy wrote is copied from that store up to the fork's turn, with everything agy kept. Any other session, as one of Claude Code's, braid writes as agy's steps, a step per message, images included; Gemini reads another agent's tool calls under their own names, as it reads agy's. An agy session forks into Claude Code and Codex like any other. Inside agy, commands read `ANTIGRAVITY_CONVERSATION_ID` and act on the current session by default, and braid reads agy's conversation titles from its annotations and index.

**Agents.** A project's conversations hold what its people know. `/braid:create accountant` has the agent you are talking to read them (`braid export --all`) and write an agent: a session braid keeps under that name, whose turns say who it is and what it knows. In the fields the conversations discuss, it takes the views and tone of the people who discussed them, and it knows the project as they do. When what it knows lacks an answer, it says so first, then gives the answer a principal expert of the field would give. `/braid:create ada-lovelace` writes a profile of a person from what they said, and `/braid:create` alone proposes every agent the conversations support. `braid fork accountant` starts a fresh copy of the agent in a new window, in Claude Code, Codex (`--to codex`) or Antigravity CLI (`--to agy`). Each copy begins with the agent's kickoff, for example connecting the knowledge base it needs, or with the prompt you give. Building an agent again adds turns after its last, so each version stays: `braid fork accountant.12` starts it as it was then. `braid agents` lists the project's agents and what each was built from. braid calls no model of its own: the agent you run writes the turns, and `braid create <name> --from <spec.json>` writes them down.

**Come back.** When you resume a session, or open a fork of one, braid shows what it is about: `braid · 5b0e2c1a.12 · Webhook retries`. In Codex, which writes no recaps, it adds Claude Code's latest recap of the session too. `braid status` shows both, where the session is kept, the worktree it ran in and what it was forked from, and `braid sessions` lists every session of the project.

| Command | |
|---|---|
| `/braid:init` | set up braid on this machine and in this project, and save this conversation |
| `/braid:status` | this session's newest turn, what it is about, and where it is kept |
| `/braid:fork [session \| session.N \| .N] [--to codex\|agy] [prompt]` | the command to continue this session, another one, or one from the end of its turn N, in a new window, in Claude Code, Codex or Antigravity CLI, starting with your prompt when you give one |
| `/braid:create [name]` | an agent built from the project's conversations, or, with no name, every agent they support; `braid fork <name>` starts a fresh copy of it |

Asking in plain language works too: "fork this from turn 4 into Codex".

## Saved correctly

`braid verify` checks a session the way `git fsck` checks a repository, and braid runs it by itself when each session ends:

- **saved**: every record of the transcript, and of each subagent's, up to where the last save stopped, is in the session's file with the same content and in the same order. Lines written since, as in a session still running, are noted for the next save.
- **loads**: a fork written from the session's file holds, line for line, what Claude Code reads to resume the transcript: the messages and tool calls, the results of parallel calls, notes and files attached to them, messages typed while the agent worked, what a compaction kept, and the session's settings. For a Codex session, the history Codex rebuilds is the same from the fork as from the rollout. For an Antigravity CLI session, the steps braid writes for a fork decode back as saved, and agy's database, when still on the machine, is one agy resumes.
- **file**: the file reads back, and every record's parent is saved

```
$ braid verify --all
braid verify 9e36aa15.41: ok
  ✓ saved: 1211 records of the transcript
  ✓ loads: 53 lines since the last compaction, the same in a fork as in the transcript
  ✓ file: 1211 records, each with its parent
```

`npm run check:resume -- <transcript.jsonl>...` goes one step further: Claude Code resumes the session and a fork braid writes from its file, against a local server that records the request Claude Code would send to the model, and the two requests are compared byte for byte. With `--to codex`, Codex resumes the fork instead, and the conversation in its request is compared with Claude Code's, item by item; with `--to antigravity` (or `--to agy`), agy resumes it, against a local server standing in for the Gemini API. Given a Codex rollout or an Antigravity CLI transcript, that agent resumes the original and the target agent resumes the fork. No model is called and nothing leaves the machine.

## How it works

braid's hooks in Claude Code, Codex and Antigravity CLI save each turn when it ends: they read only what the agent wrote since the last save, convert it with ATXF's converters (agy's with braid's own), and append it to the session's file. During a long turn, braid also saves in the background after tool calls, at most every ten seconds. When an agent crashes or is force-quit before its hooks run, the next session to start on the machine saves what it wrote, so everything the agent wrote to its transcript ends up in braid's file. A fork writes the conversation as the target agent writes its own sessions, so the agent resumes it as it resumes its own. braid calls no model of its own. [docs/design.md](docs/design.md) covers the model, storage, turns, forks and the format.

## Development

```sh
npm install
npm run check                                  # typecheck, tests, and the bundle in dist/
npm run check:resume -- ~/.claude/projects/*/*.jsonl   # forks resume in Claude Code as the originals do
npm run check:resume -- --to codex ~/.claude/projects/*/*.jsonl   # and Codex gets the conversation Claude's model read
npm run check:resume -- --to agy ~/.claude/projects/*/*.jsonl     # and Antigravity CLI gets the conversation Claude's model read
npm run check:resume -- ~/.codex/sessions/*/*/*/rollout-*.jsonl     # and Claude Code the one Codex's model read
npm run check:resume -- ~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl   # and the one agy's model read
```

`dist/braid.mjs` is committed, because the plugin runs it straight from the repository. `npm run check` rebuilds it, so commit it together with the change to `src/`.

## License

[MIT](LICENSE)
