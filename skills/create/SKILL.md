---
name: create
description: Build an agent from this project's saved conversations, which braid fork starts as a fresh copy in a new window. The agent can be a field expert (braid create accountant), a profile of a person the user talked with (braid create ada-lovelace), or every agent the conversations support at once. This skill also brings an agent up to date with what was said since it was built. Use for /braid:create, or when the user asks to make an expert, an agent or a person's profile from past conversations.
---

# Build an agent

An agent is a session that braid writes under a name. Its turns, like those of a conversation, say who it is and what it knows. `braid fork <name>` starts a fresh copy of it in a new window, which begins with its kickoff. You write the turns, and braid writes them down. braid calls no model of its own.

1. **See what there is.** `braid sessions` lists the project's conversations. `braid agents` lists the agents built so far, each with the turns it was built from.
2. **Read the conversations.** `braid export --all > <file>` writes every conversation as text. Each turn is under its name (`5b0e2c1a.12`), messages are whole, tool calls and results are in short, and credentials are hidden. Read the file in parts. `braid export <session>` writes one conversation, and `--after <n>` writes only the turns after turn n.
3. **Decide who to build.**
   - **A field** (`accountant`). The user is the expert of the fields their conversations discuss. In those fields, the agent takes the user's views, reasoning and tone. It knows the project as the user does, including what is usually taken for granted: names, numbers, dates, the decisions made and why, and what was tried and dropped.
   - **A person** (`ada-lovelace`). The agent is a profile of how that person thinks, decides and writes, built from what they said in the conversations, in their tone.
   - **With no name given.** Propose the agents the conversations support, one per field and one per person, with a line on each. Build the ones the user picks.
4. **Write the spec**, a JSON file:
   ```json
   {
     "about": "the project's accountant: runway, budget, fundraising terms",
     "turns": [
       {"user": "<who you are, and the rules>", "assistant": "<the agent taking them on>"},
       {"user": "<a question the conversations answer>", "assistant": "<the answer, in the expert's voice>"},
       {"copy": "5b0e2c1a.12"}
     ],
     "kickoff": "<what the agent does first on each start>",
     "sources": ["5b0e2c1a", "9f3e7d21"]
   }
   ```
   - **The first turn** says who the agent is, and gives it these rules:
     - Overshare: knowing more is better than knowing less.
     - When what it knows lacks the answer, the agent first says so. Then it gives the figure or answer a principal expert of the field would give, marked as such.
   - **Then the knowledge**, as turns: each fact, number and decision with its reason, in the expert's own words where they said them. Lean toward more turns. Keep each answer short, so that the whole agent stays well within a model's context. Name the turn each piece comes from, as in `(5b0e2c1a.12)`, so that the agent can look it up with `braid log`.
   - **A copied turn.** `{"copy": "<session>.<n>"}` copies a turn whole, with its tool calls and their results. Use it for a turn that shows how to reach something, such as a query to the knowledge base.
   - **The kickoff** is the first prompt of every start. It connects what the agent needs, such as the MCP server of the knowledge base or a tool the copied turns use, then says what the agent can help with.
5. **Run `braid create <name> --from <spec.json>`.**
   - For an agent that already exists, braid adds the spec's turns after its last one. Write only what is new since the agent was built: for each session `braid agents` lists, read the rest with `braid export <session> --after <n>`.
   - Each version of an agent stays: `braid fork <name>.<n>` starts it as it was after turn n.
6. **Tell the user how to start it.** `braid fork <name>` starts it in Claude Code, `--to codex` in Codex, and `--to agy` in Antigravity CLI. `braid fork <name> "<a first question>"` starts it with that question in place of its kickoff. Each start is a fresh copy: what one start learns stays in that copy until you add it to the agent with `braid create`.

If `braid` is not on PATH, run `node "$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/braid/cli")"` in its place.
