---
name: fork
description: Fork an agent conversation saved by braid into a new window, in Claude Code or Codex: this one, another (a session id, or the name the user gave it with /rename), or the end of one of its turns (<session>.<n>, or .<n> for this one), optionally starting with a prompt. Use for /braid:fork, or when the user asks to branch this conversation, continue another session, or continue a session in Codex or Claude Code.
---

# Fork a conversation

1. Run `braid fork` to branch this conversation, or `braid fork <target>` for another session. Every turn has a name, `<session>.<n>`: to go back, run `braid log` to list this conversation's turns with what each did, and `braid fork .<n>` to continue from the end of turn n (to do turn n again, fork `.<n-1>`). `<session>.<n>` names a turn of another session, by id or by any name braid finds it by. `braid sessions` lists the sessions the project keeps.
2. braid prints a command, `cd <dir> && claude --resume <id>`. Give it to the user to run in a new terminal window, where the fork continues with the whole conversation.
   - When the user says what the fork should do ("fork from turn 4 and try Redis"), pass it as the prompt, last and quoted: `braid fork .4 "try Redis"`. The fork starts with that message, however long; braid quotes it in the command it prints. If that fork was continued already, a prompt makes braid write a new one.
3. To continue in Codex, add `--to codex`: braid writes the session as a new Codex session and prints `cd <dir> && codex resume <id>`. With `--to claude-code`, a Codex session continues in Claude Code. Without `--to`, a fork continues in the agent the command runs in. Asked for again, the same fork is the same session, continued or not; add `--new` for another. An Antigravity CLI session continues in agy with `--to antigravity` (or `--to agy`): braid copies agy's own record of it and prints `cd <dir> && agy --conversation <id>`; only a session agy wrote forks into agy, and braid says so for any other. Each agent gets the messages, tool calls and results; reasoning stays behind, as only the provider that wrote it can read it, and so do the instructions and environment each agent gives its own model.
4. With no target, the user can also run `/branch` to branch in this window. braid saves a branch, like any fork, as a session of its own, with the history it was made from.

If `braid` is not on PATH, run `node "$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/braid/cli")"` in its place.
