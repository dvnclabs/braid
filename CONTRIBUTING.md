# Contributing

braid is early, so comments on the [design](docs/design.md) are as useful as code.

- **Questions and proposals:** open an issue and name the section it concerns.
- **Code:** run `npm run check` before opening a pull request. It typechecks, runs the tests, and rebuilds `dist/braid.mjs`, which is committed because the plugin runs it straight from the repository.
- **Forks:** for a change to how braid reads or writes a session, also run `npm run check:resume` on a few of your own sessions, with `--to codex` and `--to agy` when Codex or Antigravity CLI is installed ([README](README.md#development) lists the commands). Each agent resumes a fork against a local server that records its request, so no model is called and nothing leaves the machine.
- **The example:** edit `examples/pr-review/generate.py`, regenerate the file, and validate it as its README shows.
- **Corrections to [prior art](docs/design.md#prior-art):** welcome at any time, with a link to the source.
