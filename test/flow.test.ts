// End to end: braid's hooks save Claude Code, Codex and Antigravity CLI sessions in the project's .braid folder,
// and the CLI forks, merges, logs and checks them. Every step goes through the CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync as gunzip, gzipSync as gzip } from "node:zlib";
import { codex } from "@leostera/atxf/codex";
import { agyDb, agyHome, agyIndex, agyLines, braid, clone, field, must, protobuf, Rollout, run, sandbox, saved, Transcript } from "./helpers.ts";

const ALICE = "5b0e2c1a-7f3d-4c2e-9a61-0d8e4b2f6c13";
const BOB = "01a1bc3e-e950-7c4b-9e7a-62f0e9a7c418";

test("a branch made with /branch is a session of its own, its file holding the history it was made from", () => {
  const s = sandbox();
  const repo = clone(s, "dana", "dana@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  const hookIn = (session: string, tr: Transcript) => JSON.stringify({ session_id: session, transcript_path: tr.path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn(ALICE, t));
  t.user("Plan the cache.");
  t.assistant("Use an LRU.");
  braid(s.env, repo, ["hook", "stop"], hookIn(ALICE, t));
  assert.match(braid(s.env, repo, ["status", "--session", ALICE]).stdout, /^braid · 5b0e2c1a\.1 · Plan the cache\.\n/);

  // Claude Code's /branch copies the transcript under a new id: braid saves the copy whole, a session of its own.
  const BRANCH = "7c1d2e3f-0000-4000-8000-0000000000aa";
  const tb = t.fork(s.root, BRANCH);
  tb.user("Try a TTL cache instead.");
  tb.assistant("A TTL of 60 s fits.");
  braid(s.env, repo, ["hook", "stop"], hookIn(BRANCH, tb));
  assert.deepEqual(saved(repo, BRANCH).filter((r) => r.type === "message").map((r) => r.content?.[1]?.text ?? r.content), ["Plan the cache.", "Use an LRU.", "Try a TTL cache instead.", "A TTL of 60 s fits."]);
  assert.equal(saved(repo, ALICE).filter((r) => r.type === "message").length, 2, "the first session is as it was");
  assert.equal(braid(s.env, repo, ["log", "7c1d2e3f"]).stdout, "7c1d2e3f.1    Plan the cache.\n7c1d2e3f.2    Try a TTL cache instead.\n");
  const line = braid(s.env, repo, ["statusline"], JSON.stringify({ session_id: BRANCH, workspace: { current_dir: repo } }), { NO_COLOR: "1" }).stdout.trim();
  assert.equal(line, "braid · 7c1d2e3f.2 · Plan the cache.");

  // braid fork prints how to branch in a new window; a Claude Code session forks with Claude Code itself.
  assert.match(braid(s.env, repo, ["fork", "--session", ALICE]).stdout, new RegExp(`\\n  cd /work && claude --resume ${ALICE} --fork-session\\n`));
  assert.match(braid(s.env, repo, ["fork", "7c1d2e3f", "--session", ALICE]).stdout, new RegExp(`\\n  cd /work && claude --resume ${BRANCH} --fork-session`));
});

test("subagents are saved with their session, in the same file", () => {
  const s = sandbox();
  const repo = clone(s, "fay", "fay@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn);
  t.user("Audit the webhook code.");
  t.toolCall("Agent", { description: "Find webhook callers", prompt: "List callers" }, "toolu_agent1", "Three callers, see report.");

  // Claude Code writes the subagent next to the transcript, with a meta file naming the tool call.
  const dir = join(s.root, ALICE, "subagents");
  mkdirSync(dir, { recursive: true });
  const sub = new Transcript(dir, "agent-a36fc26663a698234");
  sub.add("user", { role: "user", content: "List callers" }, { isSidechain: true, agentId: "a36fc26663a698234" });
  sub.add("assistant", { id: "m1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Callers: billing, alerts, sync." }] }, { isSidechain: true, agentId: "a36fc26663a698234" });
  writeFileSync(join(dir, "agent-a36fc26663a698234.meta.json"), JSON.stringify({ agentType: "Explore", description: "Find webhook callers", toolUseId: "toolu_agent1" }));
  braid(s.env, repo, ["hook", "stop"], hookIn);

  const mine = saved(repo, ALICE);
  const link = mine.find((r) => r.type === "agent_link");
  assert.equal(link?.transcriptId, "a36fc26663a698234");
  assert.equal(link.toolCallId, "toolu_agent1");
  assert.equal(mine.find((r) => r.id === link.parentId)?.content?.[0]?.type, "tool_call", "linked from the call that spawned it");
  const agent = () => saved(repo, ALICE, "a36fc26663a698234");
  assert.deepEqual(agent().map((r) => r.role), ["user", "assistant"], "the subagent's records, in the session's file, marked with its id");

  // A later save adds only what the subagent wrote since, and links it once.
  sub.add("assistant", { id: "m2", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Also: retries." }] }, { isSidechain: true, agentId: "a36fc26663a698234" });
  braid(s.env, repo, ["hook", "stop"], hookIn);
  assert.equal(agent().length, 3);
  assert.equal(saved(repo, ALICE).filter((r) => r.type === "agent_link").length, 1, "linked once");
  assert.equal(braid(s.env, repo, ["verify", "--session", ALICE]).status, 0);
});

test("each project keeps its sessions in .braid, which git does not see; its worktrees share it; outside a repository, the folder's own", () => {
  const s = sandbox();
  const repo = clone(s, "ivy", "ivy@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const init = braid(s.env, repo, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /made \S+\/ivy\/\.braid: this project's conversations, one file each, which git does not see/);
  assert.equal(readFileSync(join(repo, ".braid", ".gitignore"), "utf8"), "# braid: conversations stay out of git.\n*\n");

  // A session in the main checkout: one file of records, one of state, and git sees nothing.
  const t = new Transcript(s.root, ALICE);
  const hookIn = (session: string, tr: Transcript, cwd: string) => JSON.stringify({ session_id: session, transcript_path: tr.path, cwd });
  braid(s.env, repo, ["hook", "session-start"], hookIn(ALICE, t, repo));
  t.user("Plan the cache.");
  t.assistant("An LRU.");
  braid(s.env, repo, ["hook", "stop"], hookIn(ALICE, t, repo));
  assert.deepEqual(readdirSync(join(repo, ".braid", "sessions")).filter((f) => f.startsWith(ALICE)).sort(), [`${ALICE}.json`, `${ALICE}.jsonl.gz`]);
  assert.equal(must(s.env, repo, "git", ["status", "--porcelain"]), "", "git does not see the folder, and no file of the project changed");

  // A session in a worktree is kept in the main checkout's folder, with the worktree it ran in.
  const feature = join(s.root, "ivy-feature");
  must(s.env, repo, "git", ["worktree", "add", "--quiet", "-b", "feature", feature]);
  const tb = new Transcript(s.root, BOB);
  braid(s.env, feature, ["hook", "session-start"], hookIn(BOB, tb, feature));
  tb.user("Write the tests.");
  tb.assistant("Wrote them.");
  braid(s.env, feature, ["hook", "stop"], hookIn(BOB, tb, feature));
  assert.ok(existsSync(join(repo, ".braid", "sessions", `${BOB}.jsonl.gz`)));
  assert.equal(existsSync(join(feature, ".braid")), false, "nothing in the worktree, which can go away");
  const sessions = braid(s.env, feature, ["sessions"]).stdout;
  assert.match(sessions, /^01a1bc3e\.1 +Write the tests\. +claude-code +just now, in ivy-feature$/m);
  assert.match(sessions, /^5b0e2c1a\.1 +Plan the cache\. +claude-code +just now$/m);
  assert.match(braid(s.env, feature, ["status", "--session", BOB]).stdout, /\n {2}ran in \S+\/ivy-feature\n/);
  assert.match(braid(s.env, feature, ["log", "5b0e2c1a"]).stdout, /^5b0e2c1a\.1 +Plan the cache\.$/m, "a worktree reads the project's sessions");

  // Outside any repository, a session is kept in the .braid folder of the folder it started in.
  const loose = join(s.root, "notes");
  mkdirSync(loose);
  const CAROL = "c0c0c0c0-0000-4000-8000-000000000001";
  const tc = new Transcript(s.root, CAROL);
  tc.user("Summarize my notes.");
  tc.assistant("Done.");
  braid(s.env, loose, ["hook", "stop"], hookIn(CAROL, tc, loose));
  assert.ok(existsSync(join(loose, ".braid", "sessions", `${CAROL}.jsonl.gz`)));
});

test("/braid:init saves the conversation it runs in, also one that started before braid was installed", () => {
  const s = sandbox();
  const repo = clone(s, "fay", "fay@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  // No session-start hook ran: braid knows neither the session nor its transcript. Claude Code names the session to
  // the commands it runs, and keeps the transcript in its projects folder.
  const projects = join(s.env.HOME!, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(projects, { recursive: true });
  const t = new Transcript(projects, ALICE);
  t.user("Install braid.");
  t.assistant("Installed.");
  const claude = { CLAUDE_CODE_SESSION_ID: ALICE };
  const init = braid(s.env, repo, ["init"], undefined, claude);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /saved this conversation \(5b0e2c1a\.1\), 3 records, in \S+\/fay\/\.braid\/sessions\/5b0e2c1a-[0-9a-f-]+\.jsonl\.gz/);
  t.user("Thanks.");
  t.assistant("You're welcome.");
  assert.match(braid(s.env, repo, ["save"], undefined, claude).stdout, /saved 2 records/);
  // BRAID_SESSION set empty names no session, whatever Claude Code names.
  assert.match(braid(s.env, repo, ["save"], undefined, { ...claude, BRAID_SESSION: "" }).stderr, /no session/);
});

test("braid verify: sessions are saved as they happened and load back the same, also read in several windows", () => {
  const s = sandbox();
  const repo = clone(s, "gus", "gus@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  // Small windows, so each save reads the transcript in several of them, with overlaps.
  const small = { BRAID_WINDOW_BYTES: "4000" };
  const t = new Transcript(s.root, ALICE);
  const hookIn = (session: string, tr: Transcript) => JSON.stringify({ session_id: session, transcript_path: tr.path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn(ALICE, t));
  for (let i = 1; i <= 12; i++) {
    t.user(`Step ${i}: ${"plan ".repeat(60)}`);
    t.assistant(`Done with step ${i}.`);
  }
  // After a resume, Claude Code writes an early line again under its uuid: several windows back.
  const early = JSON.parse(readFileSync(t.path, "utf8").split("\n")[1]!);
  appendFileSync(t.path, JSON.stringify({ ...early, cwd: "/work/sub" }) + "\n");
  braid(s.env, repo, ["hook", "stop"], hookIn(ALICE, t), small);
  const ok = braid(s.env, repo, ["verify", "--session", ALICE], undefined, small);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /braid verify 5b0e2c1a\.12: ok\n {2}✓ saved: 25 records of the transcript\n {2}✓ loads: 25 lines, the same in a fork as in the transcript/);
  assert.equal(saved(repo, ALICE).filter((r) => r.id === early.uuid).length, 2, "each line is saved once");

  // A /branch copy whose first save spans several windows saves each record once.
  const BRANCH = "7c1d2e3f-0000-4000-8000-0000000000bb";
  const tb = t.fork(s.root, BRANCH);
  for (let i = 1; i <= 12; i++) {
    tb.user(`Branch step ${i}: ${"try ".repeat(60)}`);
    tb.assistant(`Branch step ${i} done.`);
  }
  braid(s.env, repo, ["hook", "stop"], hookIn(BRANCH, tb), small);
  const ids = saved(repo, BRANCH).map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length - 1, "each line saved once: the line written twice, twice, as in the original");
  const branch = braid(s.env, repo, ["verify", "--session", BRANCH], undefined, small);
  assert.equal(branch.status, 0, branch.stdout);

  // A turn written since the last save, as in a session still running, is noted and is no problem: the next save takes it in.
  t.user("One more thing.");
  t.assistant("Noted.");
  const behind = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(behind.status, 0, behind.stdout);
  assert.match(behind.stdout, /^braid verify 5b0e2c1a\.12: ok\n[\s\S]*\n {2}· 2 records written since the last save, which the next save takes in$/m);
  braid(s.env, repo, ["hook", "stop"], hookIn(ALICE, t));
  const all = braid(s.env, repo, ["verify", "--all"]);
  assert.equal(all.status, 0, all.stdout);
  assert.doesNotMatch(all.stdout, /written since the last save/);
});

test("a session continues in Codex: braid fork --to codex writes what the model saw as a Codex session", () => {
  const s = sandbox();
  const repo = clone(s, "hal", "hal@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const path = join(s.root, `${ALICE}.jsonl`);
  let n = 0;
  const uuid = () => `5b0e2c1a-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const put = (fields: Record<string, unknown>) => {
    appendFileSync(path, JSON.stringify({ isSidechain: false, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, n)).toISOString(), cwd: repo, sessionId: ALICE, version: "2.1.316", ...fields }) + "\n");
    return fields.uuid as string;
  };
  const say = (parentUuid: string | null, role: "user" | "assistant", content: unknown, id?: string) =>
    put({ parentUuid, type: role, uuid: uuid(), message: role === "user" ? { role, content } : { id: id ?? `msg_${n}`, type: "message", role, model: "claude-sonnet-5-5", content } });

  const start = say(null, "user", "Start.");
  const kept = say(start, "assistant", [{ type: "text", text: "Earlier answer, kept by the compaction." }]);
  const boundary = uuid();
  const summary = uuid();
  put({ parentUuid: null, logicalParentUuid: kept, type: "system", subtype: "compact_boundary", uuid: boundary, content: "Conversation compacted", compactMetadata: { trigger: "auto", preservedMessages: { anchorUuid: summary, uuids: [kept], allUuids: [kept] } } });
  put({ parentUuid: boundary, type: "user", uuid: summary, isCompactSummary: true, message: { role: "user", content: "Summary: we started." } });
  const ask = say(summary, "user", `Read ${repo}/a.ts and ${repo}/b.ts.`);
  // Reasoning signed for Claude, then one response in two lines with two calls; each result hangs from its call.
  const think = say(ask, "assistant", [{ type: "thinking", thinking: "Both at once.", signature: "c2lnbmVkIGJ5IEFudGhyb3BpYw==" }], "msg_par");
  const callA = say(think, "assistant", [{ type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: `${repo}/a.ts` } }], "msg_par");
  const callB = say(callA, "assistant", [{ type: "tool_use", id: "toolu_b", name: "Read", input: { file_path: `${repo}/b.ts` } }], "msg_par");
  // A failed call, with a note Claude Code wrote for its model below the result; a message the user typed while the
  // agent worked; a notice that a background task finished, in the user's place.
  const resultB = say(callB, "user", [{ type: "tool_result", tool_use_id: "toolu_b", content: "Error: b.ts is locked", is_error: true }]);
  put({ parentUuid: resultB, type: "user", uuid: uuid(), isMeta: true, message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /skills/locks" }] } });
  const resultA = say(callA, "user", [{ type: "tool_result", tool_use_id: "toolu_a", content: "export const a = 1;" }]);
  const typed = put({ parentUuid: resultA, type: "attachment", uuid: uuid(), attachment: { type: "queued_command", prompt: "Also check the README.", commandMode: "prompt", origin: { kind: "human" } } });
  const answer = say(typed, "assistant", [{ type: "text", text: "a is 1, and b is locked." }]);
  const notice = put({ parentUuid: answer, type: "user", uuid: uuid(), origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>build finished</task-notification>" } });
  say(notice, "assistant", [{ type: "text", text: "The build finished." }]);
  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn);
  braid(s.env, repo, ["hook", "stop"], hookIn);

  // Codex keeps sessions under CODEX_HOME as sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, and resumes one by its id.
  const codexHome = join(s.root, "codex");
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex", "--cwd", elsewhere], undefined, { CODEX_HOME: codexHome });
  assert.equal(r.status, 0, r.stderr);
  const id = /codex resume (\S+)$/m.exec(r.stdout)![1]!;
  assert.match(r.stdout, /^braid: wrote 5b0e2c1a\.\d+ as a new Codex session\. To continue it in a new window, run in a terminal:\n {2}cd \S+\/elsewhere && CODEX_HOME=\S+\/codex codex resume [0-9a-f-]{36}\n$/, "a CODEX_HOME other than ~/.codex goes in the command");
  // The same fork asked for again is the same session; --new writes another.
  const twice = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex", "--cwd", elsewhere], undefined, { CODEX_HOME: codexHome });
  assert.match(twice.stdout, new RegExp(`^braid: 5b0e2c1a\\.\\d+ is already a Codex session, from an earlier fork\\. To continue it in a new window, run in a terminal:\\n {2}cd \\S+ && CODEX_HOME=\\S+ codex resume ${id}\\nbraid fork --new writes another\\.\\n$`));
  const another = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex", "--cwd", elsewhere, "--new"], undefined, { CODEX_HOME: codexHome });
  const other = /codex resume (\S+)$/m.exec(another.stdout)![1]!;
  assert.notEqual(other, id);
  rmSync(join(codexHome, "sessions", readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(`${other}.jsonl`))!));
  const files = readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  assert.match(files[0]!, new RegExp(`^\\d{4}/\\d{2}/\\d{2}/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${id}\\.jsonl$`));
  const lines = readFileSync(join(codexHome, "sessions", files[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session_meta");
  assert.deepEqual([lines[0].payload.id, lines[0].payload.cwd, lines[0].payload.model_provider], [id, realpathSync(elsewhere), "openai"]);
  // One line of history, as the model read it: what the compaction kept after its summary, both calls, then both
  // results, a failed one as its text, then the note on it, with paths moved to the new directory. The typed message
  // is the user's, and the notice a note for the model. Reasoning signed for Claude is left out.
  const there = realpathSync(elsewhere);
  const said = lines.slice(1).map(({ type, payload: p }) =>
    type === "compacted" ? `compacted: ${p.message}`
    : type !== "response_item" ? type
    : p.type === "message" ? `${p.role}: ${p.content.map((c: { text: string }) => c.text).join("")}`
    : p.type === "function_call" ? `call ${p.call_id} ${p.name} ${p.arguments}`
    : p.type === "function_call_output" ? `result ${p.call_id}: ${p.output}`
    : p.type,
  );
  assert.deepEqual(said, [
    "compacted: Summary: we started.",
    "assistant: Earlier answer, kept by the compaction.",
    `user: Read ${there}/a.ts and ${there}/b.ts.`,
    `call toolu_a Read {"file_path":"${there}/a.ts"}`,
    `call toolu_b Read {"file_path":"${there}/b.ts"}`,
    "result toolu_b: Error: b.ts is locked",
    "result toolu_a: export const a = 1;",
    "developer: Base directory for this skill: /skills/locks",
    "user: Also check the README.",
    "assistant: a is 1, and b is locked.",
    "developer: <task-notification>build finished</task-notification>",
    "assistant: The build finished.",
  ]);

  // From inside the session, the conversation as it is now, with the turn since the last save.
  say(null, "user", "One more question.");
  const now = braid(s.env, repo, ["fork", "--to", "codex", "--cwd", elsewhere], undefined, { CODEX_HOME: codexHome, BRAID_SESSION: ALICE });
  assert.equal(now.status, 0, now.stderr);
  assert.match(now.stdout, /^braid: wrote this conversation as a new Codex session/);
  assert.match(braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "gemini"]).stderr, /braid writes sessions for claude-code, codex and antigravity, not gemini/);
});

test("a session that ended right after compacting continues from the compaction, in Claude Code and in Codex", () => {
  const s = sandbox();
  const repo = clone(s, "ivy", "ivy@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const path = join(s.root, `${ALICE}.jsonl`);
  let n = 0;
  const uuid = () => `5b0e2c1a-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const put = (fields: Record<string, unknown>) => {
    appendFileSync(path, JSON.stringify({ isSidechain: false, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, n)).toISOString(), cwd: repo, sessionId: ALICE, version: "2.1.316", ...fields }) + "\n");
    return fields.uuid as string;
  };
  const say = (parentUuid: string | null, role: "user" | "assistant", content: unknown) =>
    put({ parentUuid, type: role, uuid: uuid(), message: role === "user" ? { role, content } : { id: `msg_${n}`, type: "message", role, model: "claude-sonnet-5-5", content } });
  const first = say(null, "user", "Plan the migration.");
  const kept = say(first, "assistant", [{ type: "text", text: "Step one is the schema." }]);
  const boundary = uuid();
  const summary = uuid();
  put({ parentUuid: null, logicalParentUuid: kept, type: "system", subtype: "compact_boundary", uuid: boundary, content: "Conversation compacted", compactMetadata: { trigger: "auto", preservedMessages: { anchorUuid: summary, uuids: [kept], allUuids: [kept] } } });
  put({ parentUuid: boundary, type: "user", uuid: summary, isCompactSummary: true, message: { role: "user", content: "Summary: planning a migration." } });
  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn);
  braid(s.env, repo, ["hook", "stop"], hookIn);
  const ok = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /✓ loads: \d+ lines since the last compaction, the same in a fork as in the transcript/);

  const codexHome = join(s.root, "codex");
  const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex", "--cwd", repo], undefined, { CODEX_HOME: codexHome });
  assert.equal(r.status, 0, r.stderr);
  const file = readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"))!;
  const lines = readFileSync(join(codexHome, "sessions", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const said = lines.slice(1).map(({ type, payload: p }) => (type === "compacted" ? `compacted: ${p.message}` : `${p.role}: ${p.content.map((c: { text: string }) => c.text).join("")}`));
  assert.deepEqual(said, ["compacted: Summary: planning a migration.", "assistant: Step one is the schema."]);
});

test("a fork from a turn between two compactions holds the compaction before the turn, what it kept, and the turn; nothing after", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "kim", "kim@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const path = join(s.root, `${ALICE}.jsonl`);
  let n = 0;
  const uuid = () => `5b0e2c1a-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const put = (fields: Record<string, unknown>) => {
    appendFileSync(path, JSON.stringify({ isSidechain: false, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, n)).toISOString(), cwd: repo, sessionId: ALICE, version: "2.1.316", ...fields }) + "\n");
    return fields.uuid as string;
  };
  const say = (parentUuid: string | null, role: "user" | "assistant", text: string) =>
    put({ parentUuid, type: role, uuid: uuid(), message: role === "user" ? { role, content: text } : { id: `msg_${n}`, type: "message", role, model: "claude-sonnet-5-5", content: [{ type: "text", text }] } });
  // Claude Code's compaction: a boundary with no parent, the messages it kept named in it, and the summary after it.
  const compact = (last: string, summary: string) => {
    const boundary = uuid();
    const s = uuid();
    put({ parentUuid: null, logicalParentUuid: last, type: "system", subtype: "compact_boundary", uuid: boundary, content: "Conversation compacted", compactMetadata: { trigger: "auto", preservedMessages: { anchorUuid: s, uuids: [last], allUuids: [last] } } });
    return put({ parentUuid: boundary, type: "user", uuid: s, isCompactSummary: true, message: { role: "user", content: summary } });
  };
  let at = say(say(null, "user", "Plan the migration."), "assistant", "Schema first.");
  at = say(say(at, "user", "Write the schema."), "assistant", "Wrote the schema.");
  at = compact(at, "Summary one: the migration is planned and the schema written.");
  at = say(say(at, "user", "Add the indexes."), "assistant", "Added the indexes.");
  at = say(say(at, "user", "Backfill the data."), "assistant", "Backfilled the data.");
  at = compact(at, "Summary two: indexes added, data backfilled.");
  say(say(at, "user", "Ship it."), "assistant", "Shipped.");
  braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: ALICE, transcript_path: path, cwd: repo }));
  // A summary is no prompt: the turns are the five prompts typed.
  assert.deepEqual(braid(s.env, repo, ["log", ALICE]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " ")), [
    "5b0e2c1a.1 Plan the migration.",
    "5b0e2c1a.2 Write the schema.",
    "5b0e2c1a.3 Add the indexes.",
    "5b0e2c1a.4 Backfill the data.",
    "5b0e2c1a.5 Ship it.",
  ]);

  // What each fork gives Claude Code's model, in order: the text of its messages along the chain Claude Code reads.
  const projects = join(s.env.HOME!, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"));
  const told = (turn: string) => {
    const r = braid(s.env, repo, ["fork", turn, "--cwd", repo, "--new"]);
    assert.equal(r.status, 0, r.stderr);
    const lines = readFileSync(join(projects, `${/--resume (\S+)/.exec(r.stdout)![1]}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // Claude Code reads back from the newest message, through each parent, and after a boundary, what it kept.
    const byUuid = new Map(lines.filter((l) => l.uuid).map((l) => [l.uuid, l]));
    const chain: string[] = [];
    for (let l = lines.filter((l) => l.message).at(-1); l; l = byUuid.get(l.parentUuid)) {
      if (l.subtype === "compact_boundary") {
        for (const k of [...(l.compactMetadata.preservedMessages.allUuids as string[])].reverse()) chain.push(`kept: ${byUuid.get(k)?.message?.content?.[0]?.text ?? "MISSING"}`);
        break;
      }
      const c = l.message?.content;
      if (c) chain.push(typeof c === "string" ? c : c[0].text);
    }
    return chain.reverse();
  };
  assert.deepEqual(told("5b0e2c1a.2"), ["Plan the migration.", "Schema first.", "Write the schema.", "Wrote the schema."]);
  assert.deepEqual(told("5b0e2c1a.3"), ["kept: Wrote the schema.", "Summary one: the migration is planned and the schema written.", "Add the indexes.", "Added the indexes."]);
  assert.deepEqual(told("5b0e2c1a.4"), ["kept: Wrote the schema.", "Summary one: the migration is planned and the schema written.", "Add the indexes.", "Added the indexes.", "Backfill the data.", "Backfilled the data."]);
  assert.deepEqual(told("5b0e2c1a.5"), ["kept: Backfilled the data.", "Summary two: indexes added, data backfilled.", "Ship it.", "Shipped."]);

  // Into Codex, from turn 3: Codex's record of the first compaction, what it kept, and turn 3.
  const codexHome = join(s.root, "codex");
  const r = braid(s.env, repo, ["fork", "5b0e2c1a.3", "--to", "codex", "--cwd", repo], undefined, { CODEX_HOME: codexHome });
  assert.equal(r.status, 0, r.stderr);
  const file = readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"))!;
  const lines = readFileSync(join(codexHome, "sessions", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const said = lines.slice(1).map(({ type, payload: p }) => (type === "compacted" ? `compacted: ${p.message}` : `${p.role}: ${p.content.map((c: { text: string }) => c.text).join("")}`));
  assert.deepEqual(said, ["compacted: Summary one: the migration is planned and the schema written.", "assistant: Wrote the schema.", "user: Add the indexes.", "assistant: Added the indexes."]);

  // A fork from after the second compaction holds only turn 5 of the line, and keeps its number: its next turn is 6.
  const fork = braid(s.env, repo, ["fork", "5b0e2c1a.5", "--cwd", repo, "--new"]);
  const id = /--resume (\S+)/.exec(fork.stdout)![1]!;
  const forkFile = join(projects, `${id}.jsonl`);
  let parent = readFileSync(forkFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.uuid && l.message).at(-1).uuid;
  for (const [type, text] of [["user", "Tag the release."], ["assistant", "Tagged v1."]] as const) {
    const uuid = `f0000000-0000-4000-8000-00000000000${type === "user" ? 1 : 2}`;
    const message = type === "user" ? { role: "user", content: text } : { id: "msg_f", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text }] };
    appendFileSync(forkFile, JSON.stringify({ parentUuid: parent, isSidechain: false, type, uuid, timestamp: "2026-11-09T11:00:00.000Z", cwd: repo, sessionId: id, version: "2.1.316", message }) + "\n");
    parent = uuid;
  }
  const stopFork = () => braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: id, transcript_path: forkFile, cwd: repo }));
  stopFork();
  const forkLog = () => braid(s.env, repo, ["log", id]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " "));
  assert.deepEqual(forkLog(), [`${id.slice(0, 8)}.5 Ship it.`, `${id.slice(0, 8)}.6 Tag the release.`]);
  const status = braid(s.env, repo, ["statusline"], JSON.stringify({ session_id: id, workspace: { current_dir: repo } }), { NO_COLOR: "1" }).stdout;
  assert.match(status, new RegExp(`· ${id.slice(0, 8)}\\.6 ·`));
  // The turns it leaves out are the session's it forks; those it holds, its own.
  assert.match(braid(s.env, repo, ["fork", `${id.slice(0, 8)}.3`, "--cwd", repo, "--new"]).stdout, /up to 5b0e2c1a\.3 as a new/);
  assert.match(braid(s.env, repo, ["fork", `${id.slice(0, 8)}.6`, "--cwd", repo, "--new"]).stdout, new RegExp(`up to ${id.slice(0, 8)}\\.6 as a new`));

  // A fork braid wrote before it noted those turns, numbered from its file's first, gets its numbers on its next save.
  const statePath = join(repo, ".braid", "sessions", `${id}.json`);
  const { turnsBefore, ...old } = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(turnsBefore, 4);
  writeFileSync(statePath, JSON.stringify({ ...old, turn: 2 }));
  stopFork();
  assert.deepEqual(forkLog(), [`${id.slice(0, 8)}.5 Ship it.`, `${id.slice(0, 8)}.6 Tag the release.`]);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).turn, 6);
});

test("a fork holds what Claude Code reads to resume: what a compaction kept, parallel calls beside the chain, notes, messages typed mid-turn, and the session's settings", () => {
  const s = sandbox();
  const repo = clone(s, "gus", "gus@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const path = join(s.root, `${ALICE}.jsonl`);
  let n = 0;
  const uuid = () => `5b0e2c1a-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const put = (fields: Record<string, unknown>) => {
    const line = { isSidechain: false, timestamp: new Date(Date.UTC(2026, 10, 9, 10, 0, n)).toISOString(), cwd: repo, sessionId: ALICE, version: "2.1.316", ...fields };
    appendFileSync(path, JSON.stringify(line) + "\n");
    return fields.uuid as string;
  };
  const say = (parentUuid: string | null, role: "user" | "assistant", content: unknown, id?: string) =>
    put({ parentUuid, type: role, uuid: uuid(), message: role === "user" ? { role, content } : { id: id ?? `msg_${n}`, type: "message", role, model: "claude-sonnet-5-5", content } });
  const note = (parentUuid: string, attachment: object) => put({ parentUuid, type: "attachment", uuid: uuid(), attachment });

  const start = say(null, "user", "Start.");
  const kept = say(start, "assistant", [{ type: "text", text: "Earlier answer, kept by the compaction." }]);
  const boundary = uuid();
  const summary = uuid();
  put({ parentUuid: null, logicalParentUuid: kept, type: "system", subtype: "compact_boundary", uuid: boundary, content: "Conversation compacted", compactMetadata: { trigger: "auto", preservedSegment: { headUuid: kept, anchorUuid: summary, tailUuid: kept }, preservedMessages: { anchorUuid: summary, uuids: [kept], allUuids: [kept] } } });
  put({ parentUuid: boundary, type: "user", uuid: summary, isCompactSummary: true, message: { role: "user", content: "Summary: we started." } });
  put({ type: "permission-mode", permissionMode: "auto" });
  const ask = say(summary, "user", "Read the two files.");
  // One response in two lines, two calls; each result hangs from its call, and the conversation goes on from the first.
  const callA = say(ask, "assistant", [{ type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: "a.ts" } }], "msg_par");
  const callB = say(callA, "assistant", [{ type: "tool_use", id: "toolu_b", name: "Read", input: { file_path: "b.ts" } }], "msg_par");
  const resultB = say(callB, "user", [{ type: "tool_result", tool_use_id: "toolu_b", content: "export const b = 2;" }]);
  note(resultB, { type: "bash_output_audience_note", content: "A note on the second result." });
  const resultA = say(callA, "user", [{ type: "tool_result", tool_use_id: "toolu_a", content: "export const a = 1;" }]);
  const queued = note(resultA, { type: "queued_command", prompt: "Also check the README.", commandMode: "prompt", origin: { kind: "human" } });
  const delta = note(queued, { type: "deferred_tools_delta", addedNames: ["Monitor"], removedNames: [] });
  const record = note(delta, { type: "deferred_tools_record", entries: [], nameOnlyAnnouncements: [delta] });
  put({ type: "bridge-session", bridgeSessionId: "cse_1", ownerAccountUuid: "3c5ee1cb-26a1-454b-a6f9-5625d9a0aecc" });
  say(record, "assistant", [{ type: "text", text: "Both files read, and the README." }]);

  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn);
  braid(s.env, repo, ["hook", "stop"], hookIn);
  const ok = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /✓ loads: 15 lines since the last compaction, the same in a fork as in the transcript/);

  // Without the transcript, braid writes the fork itself, from the store.
  writeFileSync(`${path}.gone`, readFileSync(path));
  writeFileSync(path, "");
  const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--cwd", repo]);
  assert.equal(r.status, 0, r.stderr);
  const id = /--resume (\S+)/.exec(r.stdout)![1]!;
  const file = join(s.env.HOME!, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const text = (l: { message?: { content?: unknown }; attachment?: unknown }) => JSON.stringify(l.message?.content ?? l.attachment ?? "");
  const find = (what: string) => lines.find((l) => text(l).includes(what));
  assert.ok(find("Earlier answer"), "what the compaction kept");
  assert.ok(!find("Start."), "not what it summarized");
  assert.ok(find("Also check the README."), "a message typed while the agent worked");
  assert.ok(find("A note on the second result."), "a note on a result beside the chain");
  assert.ok(lines.some((l) => l.type === "permission-mode"), "the session's settings");
  const [a, b, rb] = [find("toolu_a\",\"name"), find("toolu_b\",\"name"), find("export const b")];
  assert.equal(rb.parentUuid, b.uuid, "the second result hangs from its call");
  assert.equal(b.parentUuid, a.uuid, "the response's second line from its first");
  const boundaryLine = lines.find((l) => l.subtype === "compact_boundary");
  assert.equal(boundaryLine.parentUuid, null, "the compaction starts the chain");
  assert.deepEqual(boundaryLine.compactMetadata.preservedMessages.allUuids, [find("Earlier answer").uuid], "and names what it kept by its uuid in the fork");
  assert.equal(find("nameOnlyAnnouncements").attachment.nameOnlyAnnouncements[0], find("addedNames").uuid, "a line named inside an attachment, too");
  assert.equal(lines.find((l) => l.type === "bridge-session").ownerAccountUuid, "3c5ee1cb-26a1-454b-a6f9-5625d9a0aecc", "other ids stay as they are");
  assert.ok(lines.every((l) => l.sessionId === id));

  // Claude Code resumes the fork and adds a turn: the first save keeps only the new turn.
  appendFileSync(file, JSON.stringify({ parentUuid: lines.at(-1).uuid, type: "user", message: { role: "user", content: "Next." }, uuid: "b0000000-0000-4000-8000-000000000001", timestamp: "2026-11-10T12:00:00.000Z", sessionId: id, cwd: repo }) + "\n");
  const forkIn = JSON.stringify({ session_id: id, transcript_path: file, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], forkIn);
  braid(s.env, repo, ["hook", "stop"], forkIn);
  const added = saved(repo, id).filter((x) => x.type === "message");
  assert.equal(added.at(-1)?.content, "Next.", "the fork's file holds its history, then what was added");
  assert.ok(added.length > 1);
  assert.equal(braid(s.env, repo, ["verify", "--session", id]).status, 0);
});

/** The lines of a Claude Code transcript, as said: each message's text, tool calls and results, by response. */
function claudeSaid(path: string): string[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .flatMap((l) => {
      const m = l.message;
      if (!m) return [];
      const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      const who = l.type === "assistant" ? "assistant" : l.isMeta ? "note" : "user";
      return blocks.map((b: Record<string, unknown>) =>
        b.type === "text" ? `${who}: ${b.text}`
        : b.type === "tool_use" ? `call ${b.id} ${b.name} ${JSON.stringify(b.input)}`
        : b.type === "tool_result" ? `result ${b.tool_use_id}: ${b.content}`
        : String(b.type),
      );
    });
}

test("Codex sessions save as they happen, from braid's hooks in Codex, and continue in Claude Code", () => {
  const s = sandbox();
  const repo = clone(s, "jo", "jo@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const codexHome = join(s.root, "codex");
  mkdirSync(codexHome);
  // A hook of the user's own, which braid leaves as it is.
  writeFileSync(join(codexHome, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-me", timeout: 5 }] }] } }));
  const env = { ...s.env, CODEX_HOME: codexHome };
  assert.match(braid(env, repo, ["init"]).stdout, /added braid's hooks to \S+\/hooks\.json, so braid saves Codex sessions too: open \/hooks in Codex once to trust them/);
  const commands = () => {
    const hooks = JSON.parse(readFileSync(join(codexHome, "hooks.json"), "utf8")).hooks as Record<string, { hooks: { command: string; timeout: number }[] }[]>;
    return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.flatMap((g) => g.hooks.map((h) => `${h.command.replace(/^\S+\/\.local\/bin\/braid /, "braid ")} ${h.timeout}`))]));
  };
  const installed = {
    Stop: ["notify-me 5", "braid hook stop --agent codex 30"],
    SessionStart: ["braid hook session-start --agent codex 15"],
    PostToolUse: ["braid hook post-tool-use --agent codex 10"],
    SessionEnd: ["braid hook session-end --agent codex 3"],
  };
  assert.deepEqual(commands(), installed);
  // Set up again, braid's hooks are there once; undone, the user's own stays.
  assert.doesNotMatch(braid(env, repo, ["init"]).stdout, /hooks\.json/);
  assert.deepEqual(commands(), installed);
  assert.match(braid(env, repo, ["init", "--undo"]).stdout, /took braid's hooks out of \S+\/hooks\.json/);
  assert.deepEqual(commands(), { Stop: ["notify-me 5"] });
  braid(env, repo, ["init"]);

  // Codex runs SessionStart before it writes the rollout, and Stop after each turn.
  const ID = "01a1d58a-9cbc-7901-ae2d-6eed8de9cde3";
  const hook = (name: string, transcript: string | null, extra: NodeJS.ProcessEnv = {}) =>
    braid(env, repo, ["hook", name, "--agent", "codex"], JSON.stringify({ session_id: ID, transcript_path: transcript, cwd: repo, hook_event_name: name, model: "gpt-5.5" }), extra);
  assert.equal(hook("session-start", null).status, 0);
  const r = new Rollout(codexHome, ID, repo);
  r.turn("Fix the bug in a.ts.", repo);
  r.reasoning("Read both files.");
  r.call("exec_command", { cmd: "cat a.ts" }, "call_a");
  r.call("exec_command", { cmd: "cat b.ts" }, "call_b");
  r.line("token_usage_record", { total_token_usage: { input_tokens: 10, output_tokens: 1 } });
  r.output("call_a", "Process exited with code 0\nOutput:\nexport const a = 1;\n");
  r.output("call_b", "Process exited with code 1\nOutput:\ncat: b.ts: No such file\n");
  r.assistant("a.ts is fine; b.ts is missing, so I add it.");
  r.patch("*** Begin Patch\n*** Add File: b.ts\n+export const b = 2;\n*** End Patch\n", "call_p");
  r.output("call_p", "Success. Updated the following files:\nA b.ts\n", true);
  r.end();
  // Saved in windows of a few lines, as a long rollout is.
  assert.equal(hook("stop", r.path, { BRAID_WINDOW_BYTES: "600" }).stdout, "");
  r.turn("Now run the tests.", repo, false);
  r.item({ type: "message", role: "user", content: [{ type: "input_text", text: "<skill>\n<name>tests</name>\nRun npm test.\n</skill>" }] });
  r.call("exec_command", { cmd: "npm test" }, "call_t");
  r.output("call_t", { content: "1 failing", success: false });
  r.assistant("One test fails.");
  r.end();
  assert.equal(hook("stop", r.path, { BRAID_WINDOW_BYTES: "600" }).stdout, "");

  // The log lists the conversation, without the instructions, environment and AGENTS.md Codex gave its model.
  const log = braid(env, repo, ["log", ID, "--records"]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/^\S+\s+/, ""));
  assert.deepEqual(log, [
    "user      Fix the bug in a.ts.",
    "assistant ",
    "assistant → exec_command cat a.ts",
    "assistant → exec_command cat b.ts",
    "tool      Process exited with code 0 Output: export const a = 1;",
    "tool      Process exited with code 1 Output: cat: b.ts: No such file",
    "assistant a.ts is fine; b.ts is missing, so I add it.",
    "assistant → apply_patch",
    "tool      Success. Updated the following files: A b.ts",
    "user      Now run the tests.",
    "user      <skill> <name>tests</name> Run npm test. </skill>",
    "assistant → exec_command npm test",
    "tool      1 failing",
    "assistant One test fails.",
  ]);
  const verified = braid(env, repo, ["verify", "--session", ID]);
  assert.equal(verified.status, 0, verified.stdout);
  assert.match(verified.stdout, /✓ loads: 26 lines as Codex wrote them, and 14 items, the same in a fork as in the rollout/);

  // From inside Codex, braid finds the session by CODEX_THREAD_ID, which Codex gives the commands it runs, and the
  // rollout under CODEX_HOME. A commit the agent makes is noted in its conversation.
  r.turn("Thanks.", repo, false);
  const inCodex = { ...env, CODEX_THREAD_ID: ID };
  writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
  must(inCodex, repo, "git", ["add", "b.ts"]);
  must(inCodex, repo, "git", ["commit", "--quiet", "-m", "Add b.ts"]);
  assert.equal(braid(inCodex, repo, ["save"]).stdout, "braid: saved 3 records, up to 01a1d58a.3\n");
  assert.match(braid(env, repo, ["log", ID, "--records"]).stdout, /user {6}Thanks\.\n$/);
  // A fork asked for from inside Codex continues in Codex, as a branch of this conversation.
  const branch = braid(inCodex, repo, ["fork"]);
  assert.match(branch.stdout, /^braid: wrote this conversation as a new Codex session\. To continue it in a new window, run in a terminal:\n {2}cd \S+ && CODEX_HOME=\S+ codex resume [0-9a-f-]{36}\n$/);

  // In Claude Code, as Claude Code writes a conversation: each response one message, results after it, Codex's own
  // context left behind, and what Codex wrote in the user's place a note. Codex's reasoning stays with OpenAI.
  const there = join(s.root, "there");
  mkdirSync(there);
  const claude = join(s.env.HOME!, ".claude");
  const f = braid(env, repo, ["fork", "01a1d58a", "--cwd", there]);
  assert.equal(f.status, 0, f.stderr);
  const fork = /claude --resume (\S+)$/m.exec(f.stdout)![1]!;
  assert.match(f.stdout, /^braid: wrote 01a1d58a\.3 as a new Claude Code session\./);
  const file = join(claude, "projects", realpathSync(there).replace(/[^A-Za-z0-9]/g, "-"), `${fork}.jsonl`);
  assert.deepEqual(claudeSaid(file), [
    "user: Fix the bug in a.ts.",
    'call call_a exec_command {"cmd":"cat a.ts"}',
    'call call_b exec_command {"cmd":"cat b.ts"}',
    "result call_a: Process exited with code 0\nOutput:\nexport const a = 1;\n",
    "result call_b: Process exited with code 1\nOutput:\ncat: b.ts: No such file\n",
    "assistant: a.ts is fine; b.ts is missing, so I add it.",
    'call call_p apply_patch {"input":"*** Begin Patch\\n*** Add File: b.ts\\n+export const b = 2;\\n*** End Patch\\n"}',
    "result call_p: Success. Updated the following files:\nA b.ts\n",
    "user: Now run the tests.",
    "note: <skill>\n<name>tests</name>\nRun npm test.\n</skill>",
    'call call_t exec_command {"cmd":"npm test"}',
    "result call_t: 1 failing",
    "assistant: One test fails.",
    "user: Thanks.",
  ]);
  // A response's lines share its id, and each line continues the one before.
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[1].message.id, lines[2].message.id);
  assert.notEqual(lines[2].message.id, lines[5].message.id);
  assert.deepEqual(lines.map((l, i) => l.parentUuid === (i ? lines[i - 1].uuid : null)), lines.map(() => true));
  assert.equal(lines.find((l) => l.message.content[0]?.tool_use_id === "call_t").message.content[0].is_error, true);

  // Into Codex again, Codex's own lines go out as it wrote them, its reasoning and bookkeeping too; only the
  // session_meta line names the new session and directory.
  const rollout = readFileSync(r.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const again = braid(env, repo, ["fork", "01a1d58a", "--to", "codex", "--cwd", there]);
  const againId = /codex resume (\S+)$/m.exec(again.stdout)![1]!;
  const rolloutOf = (id: string) =>
    readFileSync(join(codexHome, "sessions", readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(`${id}.jsonl`))!), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const copy = rolloutOf(againId);
  // Paths move to the new directory, as in any fork.
  const moved = (l: unknown) => JSON.parse(JSON.stringify(l).split(repo).join(realpathSync(there)));
  assert.deepEqual(copy.slice(1), rollout.slice(1).map(moved));
  assert.deepEqual([copy[0].payload.id, copy[0].payload.cwd, copy[0].payload.cli_version], [againId, realpathSync(there), "0.169.0"]);

  // Continued in Claude Code and back into Codex: Codex's lines as it wrote them, then Claude's turn converted.
  const last = lines.at(-1);
  appendFileSync(file, JSON.stringify({ ...last, parentUuid: last.uuid, uuid: "c1aude00-0000-4000-8000-000000000001", type: "user", isMeta: undefined, message: { role: "user", content: "And in Claude?" }, timestamp: "2026-11-09T12:00:00.000Z" }) + "\n");
  appendFileSync(file, JSON.stringify({ ...last, parentUuid: "c1aude00-0000-4000-8000-000000000001", uuid: "c1aude00-0000-4000-8000-000000000002", type: "assistant", isMeta: undefined, message: { id: "msg_c1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "thinking", thinking: "Signed.", signature: "c2ln" }, { type: "text", text: "Here too." }] }, timestamp: "2026-11-09T12:00:01.000Z" }) + "\n");
  braid(env, repo, ["hook", "stop"], JSON.stringify({ session_id: fork, transcript_path: file, cwd: there }));
  const hop = /codex resume (\S+)$/m.exec(braid(env, repo, ["fork", fork.slice(0, 8), "--to", "codex", "--cwd", there]).stdout)![1]!;
  const hopped = rolloutOf(hop);
  const said = (l: { type: string; payload: { type?: string; role?: string; content?: { text: string }[] } }) => `${l.payload.role}: ${l.payload.content?.map((c) => c.text).join("")}`;
  // The Claude session's file holds the conversation as Claude Code read it, so back in Codex it is the same conversation,
  // without what only Codex keeps (its events and token counts) and what only Claude reads (its signed reasoning); a note
  // Codex wrote in the user's place, such as a skill's text, comes back as a developer message.
  const messages = (ls: typeof rollout) => ls.filter((l) => l.type === "response_item" && l.payload?.type === "message" && l.payload.role !== "developer").map(said).filter((m: string) => !/<environment_context>|AGENTS\.md|<skill>/.test(m));
  assert.deepEqual(messages(hopped), [...messages(rollout), "user: And in Claude?", "assistant: Here too."]);
  assert.equal(hopped[0].payload.id, hop);

  // SessionEnd: Codex gives it three seconds, so braid saves and checks the session after the hook returns.
  r.assistant("You're welcome.");
  const stateFile = join(repo, ".braid", "sessions", `${ID}.json`);
  const checked = () => JSON.parse(readFileSync(stateFile, "utf8")).verified?.at;
  const before = checked();
  assert.equal(hook("session-end", r.path).status, 0);
  for (let i = 0; i < 100 && checked() === before; i++) spawnSync("sleep", ["0.1"]);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).verified?.ok, true);
  assert.match(braid(env, repo, ["log", ID, "--records"]).stdout, /assistant You're welcome\.\n$/);
});

test("a session continued in Codex is saved where it left off, and comes back to Claude Code", () => {
  const s = sandbox();
  const repo = clone(s, "kit", "kit@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const codexHome = join(s.root, "codex");
  mkdirSync(codexHome);
  const env = { ...s.env, CODEX_HOME: codexHome };
  braid(env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  t.user("Plan the release.");
  const head = t.assistant("First, tag the version.");
  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo });
  braid(env, repo, ["hook", "session-start"], hookIn);
  braid(env, repo, ["hook", "stop"], hookIn);

  const r = braid(env, repo, ["fork", "5b0e2c1a", "--to", "codex", "--cwd", repo]);
  assert.equal(r.status, 0, r.stderr);
  const id = /codex resume (\S+)$/m.exec(r.stdout)![1]!;
  const file = join(codexHome, "sessions", readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(`${id}.jsonl`))!);
  const copied = readFileSync(file, "utf8").trim().split("\n").length;
  // Codex resumes the rollout braid wrote, and appends to it.
  const append = (type: string, payload: object) => appendFileSync(file, JSON.stringify({ timestamp: "2026-11-09T11:00:00.000Z", type, payload }) + "\n");
  append("event_msg", { type: "task_started", turn_id: "t1" });
  append("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "<permissions instructions>\nWrite in the workspace.\n</permissions instructions>" }] });
  append("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${repo}</cwd>\n</environment_context>` }] });
  append("turn_context", { cwd: repo, model: "gpt-5.5", model_provider: "openai" });
  append("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Then what?" }] });
  append("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Then write the notes." }] });
  append("event_msg", { type: "task_complete", turn_id: "t1" });
  const codexIn = JSON.stringify({ session_id: id, transcript_path: file, cwd: repo, hook_event_name: "Stop" });
  braid(env, repo, ["hook", "session-start", "--agent", "codex"], codexIn);
  braid(env, repo, ["hook", "stop", "--agent", "codex"], codexIn);

  // The Codex session is a session of its own: its file holds the history it was written from, then what Codex added.
  const sessions = braid(env, repo, ["sessions"]).stdout;
  assert.match(sessions, new RegExp(`^${id.slice(0, 8)}\\.2 .* codex +just now, a fork of 5b0e2c1a\\.1$`, "m"));
  assert.deepEqual(
    braid(env, repo, ["log", id, "--records"]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/^\S+\s+/, "")).filter((l) => /^(user|assistant)/.test(l)),
    ["user      Plan the release.", "assistant First, tag the version.", "user      Then what?", "assistant Then write the notes."],
  );
  const state = JSON.parse(readFileSync(join(repo, ".braid", "sessions", `${id}.json`), "utf8"));
  assert.deepEqual([state.harness, state.forkedFrom], ["codex", { session: ALICE, turn: 1 }]);
  assert.ok(copied > 0 && head);
  assert.equal(saved(repo, id).at(-1).ext.braid.actor.userAgent, "codex");
  const v = braid(env, repo, ["verify", "--session", id]);
  assert.equal(v.status, 0, v.stdout);

  // Back in Claude Code: the Claude session's own lines, then what was said in Codex.
  const back = braid(env, repo, ["fork", id.slice(0, 8), "--cwd", repo]);
  assert.equal(back.status, 0, back.stderr);
  const fork = /claude --resume (\S+)$/m.exec(back.stdout)![1]!;
  const path = join(s.env.HOME!, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), `${fork}.jsonl`);
  // Claude's signed reasoning stayed behind when the conversation went through Codex; the rest comes back as it was said.
  assert.deepEqual(claudeSaid(path), ["user: Plan the release.", "assistant: First, tag the version.", "user: Then what?", "assistant: Then write the notes."]);
});

test("braid shows what a session is about: its title in the status line and braid status, and where it stands when it resumes", () => {
  const s = sandbox();
  const repo = clone(s, "ida", "ida@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  const hookIn = (source?: string) => JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo, ...(source ? { source } : {}) });
  const statusline = (env: NodeJS.ProcessEnv = {}) => braid(s.env, repo, ["statusline"], JSON.stringify({ session_id: ALICE, workspace: { current_dir: repo } }), env).stdout.trim();
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  const started = (out: string) => JSON.parse(out || "{}") as { systemMessage?: string };

  // Before Claude Code titles the session, its first prompt stands for it.
  t.user("<command-name>/braid:init</command-name>");
  t.user("Add retries to the webhook sender");
  t.assistant("Added exponential backoff with jitter.");
  braid(s.env, repo, ["hook", "stop"], hookIn());
  assert.equal(plain(statusline()), "braid · 5b0e2c1a.2 · Add retries to the webhook sender", "the newest turn by name: a command you typed is a turn too");

  // Claude Code's own title, then the recap it writes when you come back to the session.
  t.raw({ type: "ai-title", aiTitle: "Webhook retries with backoff", sessionId: ALICE });
  t.system("away_summary", "You're adding retries to the webhook sender; backoff is in, next is a time budget.");
  braid(s.env, repo, ["hook", "stop"], hookIn());
  assert.equal(statusline({ NO_COLOR: "1" }), "braid · 5b0e2c1a.2 · Webhook retries with backoff", "a title and a recap start no turn");
  assert.equal(statusline(), "\x1b[2mbraid\x1b[22m\x1b[2m · \x1b[22m5b0e2c1a.2\x1b[2m · \x1b[22mWebhook retries with backoff", "the label and separators dimmed");
  const status = braid(s.env, repo, ["status", "--session", ALICE]).stdout;
  assert.match(status, /^braid · 5b0e2c1a\.2 · Webhook retries with backoff\n {2}recap, [^:]+: You're adding retries to the webhook sender; backoff is in, next is a time budget\.\n/);

  // Resuming shows what the session is about. Claude Code shows its own recap again, so braid adds none there.
  assert.equal(started(braid(s.env, repo, ["hook", "session-start"], hookIn("resume")).stdout).systemMessage, "braid · 5b0e2c1a.2 · Webhook retries with backoff");
  assert.equal(started(braid(s.env, repo, ["hook", "session-start"], hookIn("startup")).stdout).systemMessage, undefined, "a new session has nothing to recap");

  // A name you give with /rename wins over Claude Code's titles, also newer ones.
  t.raw({ type: "custom-title", customTitle: "retries-v2", sessionId: ALICE });
  t.raw({ type: "ai-title", aiTitle: "A newer title", sessionId: ALICE });
  braid(s.env, repo, ["hook", "stop"], hookIn());
  assert.equal(statusline({ NO_COLOR: "1" }), "braid · 5b0e2c1a.2 · retries-v2");

  // A session saved before braid kept titles gets its own back from the store, the name you gave included.
  const statePath = join(repo, ".braid", "sessions", `${ALICE}.json`);
  const { title: _title, recap: _recap, ...older } = JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify(older));
  t.raw({ type: "ai-title", aiTitle: "Yet another title", sessionId: ALICE });
  braid(s.env, repo, ["hook", "stop"], hookIn());
  assert.equal(statusline({ NO_COLOR: "1" }), "braid · 5b0e2c1a.2 · retries-v2");

  // A fork into Codex is about what its source was about. Codex writes no recaps, so braid shows Claude Code's latest.
  const codexHome = join(s.root, "codex");
  const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex"], undefined, { CODEX_HOME: codexHome });
  assert.equal(r.status, 0, r.stderr);
  const id = /codex resume (\S+)$/m.exec(r.stdout)![1]!;
  const codexIn = JSON.stringify({ session_id: id, cwd: repo, source: "resume", transcript_path: null });
  const inCodex = started(braid(s.env, repo, ["hook", "session-start", "--agent", "codex"], codexIn, { CODEX_HOME: codexHome }).stdout).systemMessage;
  assert.equal(inCodex?.split("\n")[0], `braid · ${id.slice(0, 8)}.2 · retries-v2, a fork of 5b0e2c1a.2`);
  assert.match(inCodex!, /\nLast recap, [^:]+: You're adding retries to the webhook sender; backoff is in, next is a time budget\.$/);
});

test("braid init keeps the status line that ran before braid, also over another braid's", () => {
  const s = sandbox();
  const repo = clone(s, "joe", "joe@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const settings = join(s.env.HOME!, ".claude", "settings.json");
  mkdirSync(join(s.env.HOME!, ".claude"), { recursive: true });
  writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: "echo mine" } }));
  braid(s.env, repo, ["init"]);
  const previousFile = join(s.env.XDG_CONFIG_HOME!, "braid", "statusline.json");
  assert.equal(JSON.parse(readFileSync(previousFile, "utf8")).previous, "echo mine");

  // A braid set up under another home left its own status line here: init keeps "echo mine" as the one before braid.
  writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: "/tmp/elsewhere/.local/bin/braid statusline" } }));
  braid(s.env, repo, ["init"]);
  assert.equal(JSON.parse(readFileSync(previousFile, "utf8")).previous, "echo mine");
  const line = (env: NodeJS.ProcessEnv = {}) => braid(s.env, repo, ["statusline"], JSON.stringify({ session_id: ALICE, workspace: { current_dir: repo } }), { NO_COLOR: "1", ...env }).stdout.trim();
  assert.match(line(), /^mine · braid · 5b0e2c1a/);

  // And a previous line that is braid's own is never run before braid's.
  writeFileSync(previousFile, JSON.stringify({ previous: "/tmp/elsewhere/.local/bin/braid statusline" }));
  assert.match(line(), /^braid · 5b0e2c1a/);
});

test("every turn has a name, <session>.<n>: braid log lists them, braid fork takes them, and a fork continues the numbering", () => {
  const s = sandbox();
  const repo = clone(s, "lea", "lea@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  const stop = (session: string, path: string) => braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: session, transcript_path: path, cwd: repo }));
  t.user("Plan the cache.");
  t.assistant("Keep it in memory, with a TTL.");
  t.user("Write the cache.");
  t.toolCall("Write", { file_path: join(repo, "cache.ts"), content: "export {}" }, "toolu_w1", "ok");
  t.toolCall("Edit", { file_path: join(repo, "app.ts"), old_string: "a", new_string: "b" }, "toolu_w2", "ok");
  t.assistant("Wrote cache.ts and used it in app.ts.");
  t.user("Thanks.");
  t.assistant("You're welcome.");
  stop(ALICE, t.path);

  // One line per turn: its name, the prompt, and what it did.
  const log = braid(s.env, repo, ["log", ALICE]).stdout;
  assert.deepEqual(log.split("\n").filter(Boolean), [
    "5b0e2c1a.1    Plan the cache.",
    "5b0e2c1a.2    Write the cache.  (2 files edited, 2 tool calls)",
    "5b0e2c1a.3    Thanks.",
  ]);
  assert.match(braid(s.env, repo, ["log", ALICE, "--records"]).stdout, /^5b0e2c1a\.2 +tool +ok$/m, "each record under its turn");
  const line = braid(s.env, repo, ["statusline"], JSON.stringify({ session_id: ALICE, workspace: { current_dir: repo } }), { NO_COLOR: "1" }).stdout;
  assert.match(line, /^braid · 5b0e2c1a\.3 · Plan the cache\.$/m);

  // A fork from the end of turn 2 holds turns 1 and 2, and continues as turn 3 of its own.
  const fork = braid(s.env, repo, ["fork", ".2", "--session", ALICE]);
  assert.equal(fork.status, 0, fork.stderr);
  assert.match(fork.stdout, /^braid: wrote the conversation up to 5b0e2c1a\.2 as a new Claude Code session\./);
  assert.match(fork.stdout, /&& claude --resume /, "Claude Code's own home needs no setting");
  // A CLAUDE_CONFIG_DIR other than ~/.claude, as a profile of Orca's sets, goes in the command, so any terminal finds the session.
  const profile = join(s.root, "profile with space");
  const elsewhere = braid(s.env, repo, ["fork", ".2", "--session", ALICE], undefined, { CLAUDE_CONFIG_DIR: profile });
  assert.match(elsewhere.stdout, new RegExp(`&& CLAUDE_CONFIG_DIR='${profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' claude --resume [0-9a-f-]{36}`));
  assert.equal(readdirSync(join(profile, "projects")).length, 1, "and the fork is written there");
  const id = /--resume (\S+)/.exec(fork.stdout)![1]!;
  const file = join(s.env.HOME!, ".claude", "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
  const written = readFileSync(file, "utf8");
  assert.match(written, /Wrote cache\.ts and used it in app\.ts\./);
  assert.doesNotMatch(written, /Thanks\./);
  const last = JSON.parse(written.trim().split("\n").filter((l) => JSON.parse(l).uuid).at(-1)!).uuid;
  const more = (parentUuid: string, uuid: string, type: "user" | "assistant", content: unknown) =>
    appendFileSync(file, JSON.stringify({ parentUuid, isSidechain: false, type, uuid, timestamp: "2026-11-14T10:00:00.000Z", cwd: repo, sessionId: id, version: "2.1.319", message: type === "user" ? { role: "user", content } : { id: "msg_f", type: "message", role: "assistant", model: "claude-sonnet-5-5", content, stop_reason: "end_turn" } }) + "\n");
  more(last, "f0000000-0000-4000-8000-000000000001", "user", "Use an LRU instead.");
  more("f0000000-0000-4000-8000-000000000001", "f0000000-0000-4000-8000-000000000002", "assistant", [{ type: "text", text: "Switched to an LRU." }]);
  stop(id, file);
  assert.deepEqual(braid(s.env, repo, ["log", id]).stdout.split("\n").filter(Boolean), [
    `${id.slice(0, 8)}.1    Plan the cache.`,
    `${id.slice(0, 8)}.2    Write the cache.  (2 files edited, 2 tool calls)`,
    `${id.slice(0, 8)}.3    Use an LRU instead.`,
  ]);
  assert.match(braid(s.env, repo, ["status", "--session", id]).stdout, /\n {2}a fork of 5b0e2c1a\.2\n/);
  // A fork's file holds the turns before it too; a name you gave works as the session's.
  assert.match(braid(s.env, repo, ["fork", `${id.slice(0, 8)}.1`, "--session", ALICE, "--new"]).stdout, new RegExp(`up to ${id.slice(0, 8)}\\.1 as a new`));
  t.raw({ type: "custom-title", customTitle: "cache-work", sessionId: ALICE });
  stop(ALICE, t.path);
  assert.match(braid(s.env, repo, ["fork", "cache-work.3", "--session", id]).stdout, /up to 5b0e2c1a\.3 as a new/);
  assert.match(braid(s.env, repo, ["fork", ".9", "--session", ALICE]).stderr, /5b0e2c1a has no turn 9; braid log lists its turns/);

  // A prompt, last, is the fork's first message. The fork of .2 was continued, so asked for again it is that session; with
  // a prompt it is a new direction, a session of its own.
  assert.match(braid(s.env, repo, ["fork", ".2", "--session", ALICE]).stdout, new RegExp(`already a Claude Code session[\\s\\S]*claude --resume ${id}\n`));
  const prompted = braid(s.env, repo, ["fork", ".2", "Try a TTL cache instead.", "--session", ALICE]).stdout;
  const promptedId = /claude --resume (\S+) /.exec(prompted)![1]!;
  assert.notEqual(promptedId, id);
  assert.match(prompted, /claude --resume \S+ 'Try a TTL cache instead\.'\n$/);
  // However long, the prompt reaches the agent whole, as one argument.
  const long = `Keep the LRU, but:\n- cap it at 10'000 entries\n- log each "eviction" with $KEY and \`time\`\n\n${"Explain why. ".repeat(200)}`;
  const command = /run in a terminal:\n {2}([\s\S]*)\n$/.exec(braid(s.env, repo, ["fork", ".1", "--session", ALICE, long]).stdout)![1]!;
  const bin = join(s.root, "stub");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nfor a; do printf '[%s]\\n' "$a"; done\n`, { mode: 0o755 });
  const args = must({ ...s.env, PATH: `${bin}:${s.env.PATH}` }, repo, "sh", ["-c", command]);
  assert.equal(args, `[--resume]\n[${/--resume (\S+)/.exec(command)![1]}]\n[${long.trim()}]\n`);
  // With no session named, a first argument with a space in it is the prompt, for this session.
  assert.match(braid(s.env, repo, ["fork", "Try a TTL cache instead.", "--session", ALICE]).stdout, /claude --resume 5b0e2c1a-\S+ --fork-session 'Try a TTL cache instead\.'\n/);
  assert.match(braid(s.env, repo, ["fork", "nosuch", "--session", ALICE]).stderr, /no session matches nosuch/);
});
test("braid migrate moves conversations from braid 0.1's ~/.braid into the projects they ran in", () => {
  const s = sandbox();
  const repo = clone(s, "max", "max@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  // braid 0.1's layout: a git store in ~/.braid, each session a ref whose tree holds its records in chunks, and its state beside it.
  const home = join(s.env.HOME!, ".braid");
  const store = join(home, ".git", "braid", "store");
  must(s.env, s.root, "git", ["init", "--quiet", home]);
  must(s.env, s.root, "git", ["init", "--quiet", "--bare", store]);
  // braid 0.1 committed as the person: an identity of its own, so the commit does not depend on the machine's host name.
  const who = { GIT_AUTHOR_NAME: "max", GIT_AUTHOR_EMAIL: "max@example.com", GIT_COMMITTER_NAME: "max", GIT_COMMITTER_EMAIL: "max@example.com" };
  const g = (args: string[], input?: string) => must({ ...s.env, ...who }, s.root, "git", ["--git-dir", store, ...args], input).trim();
  const rec = (id: string, parentId: string | null, role: string, content: string) => JSON.stringify({ type: "message", id, parentId, role, content, ext: { braid: { session: ALICE } } });
  const blob = (text: string) => g(["hash-object", "-w", "--stdin"], text);
  const chunk1 = blob(`${rec("u1", null, "user", "Plan the cache.")}\n${rec("a1", "u1", "assistant", "An LRU.")}\n`);
  const chunk2 = blob(`${rec("u2", "a1", "user", "Thanks.")}\n`);
  const agent = blob(`${JSON.stringify({ type: "message", id: "s1", parentId: null, role: "user", content: "List callers", ext: { braid: { agent: "a36f" } } })}\n`);
  const records = g(["mktree"], `100644 blob ${chunk1}\t000001.jsonl\n100644 blob ${chunk2}\t000002.jsonl\n`);
  const agentDir = g(["mktree"], `100644 blob ${agent}\t000001.jsonl\n`);
  const agents = g(["mktree"], `040000 tree ${agentDir}\ta36f\n`);
  const root = g(["mktree"], `040000 tree ${records}\trecords\n040000 tree ${agents}\tagents\n`);
  const commit = g(["commit-tree", root, "-m", "save 2"]);
  g(["update-ref", `refs/sessions/${ALICE}/${ALICE}`, commit]);
  mkdirSync(join(home, ".git", "braid", "sessions"), { recursive: true });
  writeFileSync(join(home, ".git", "braid", "sessions", `${ALICE}.json`), JSON.stringify({ session: ALICE, conv: ALICE, harness: "claude-code", chunks: 2, code: repo, published: {}, title: { text: "cache-work", by: "user" } }));

  const moved = braid(s.env, s.root, ["migrate"]);
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, /^braid: moved 1 session into \S+\/max\/\.braid$/m);
  assert.deepEqual(saved(repo, ALICE).map((r) => r.content), ["Plan the cache.", "An LRU.", "Thanks."]);
  assert.deepEqual(saved(repo, ALICE, "a36f").map((r) => r.content), ["List callers"]);
  const state = JSON.parse(readFileSync(join(repo, ".braid", "sessions", `${ALICE}.json`), "utf8"));
  assert.equal(state.published, undefined, "what braid 0.1 kept for publishing stays behind");
  assert.equal(state.title.text, "cache-work");
  assert.match(braid(s.env, repo, ["log", "cache-work"]).stdout, /^5b0e2c1a\.1 +Plan the cache\.\n5b0e2c1a\.2 +Thanks\.\n$/);
  // Run again, it moves nothing twice.
  assert.match(braid(s.env, s.root, ["migrate"]).stdout, /left 1 session already moved as it is/);
  assert.equal(saved(repo, ALICE).length, 3);
});

test("braid init takes out braid 0.1's git hooks and puts back the hooks they wrapped; until then they do nothing", () => {
  const s = sandbox();
  const repo = clone(s, "ned", "ned@example.com");
  const hooks = join(repo, ".git", "hooks");
  // braid 0.1's pre-push hook, which kept the repository's own hook as pre-push.local and called braid git-hook.
  writeFileSync(join(hooks, "pre-push.local"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const old = "#!/bin/sh\n# braid hook: runs the hook it replaced (kept as pre-push.local), then braid.\nexec braid git-hook pre-push \"$@\"\n";
  writeFileSync(join(hooks, "pre-push"), old, { mode: 0o755 });
  writeFileSync(join(hooks, "post-commit"), old.replace(/pre-push/g, "post-commit"), { mode: 0o755 });
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const quiet = braid(s.env, repo, ["git-hook", "post-commit"]);
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, "", ""], "a hook braid 0.1 left does nothing");
  const init = braid(s.env, repo, ["init"]);
  assert.match(init.stdout, /took braid 0\.1's post-commit hook out of /);
  assert.match(init.stdout, /took braid 0\.1's pre-push hook out of /);
  assert.equal(readFileSync(join(hooks, "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n", "the repository's own hook is back");
  assert.equal(existsSync(join(hooks, "post-commit")), false);
  must(s.env, repo, "git", ["push", "--quiet", "origin", "HEAD:main"]);
});

test("a session's file is gzip, one member per save, which zcat reads whole; braid 0.2's plain files are compressed on their next save; a save cut short is reported", () => {
  const s = sandbox();
  const repo = clone(s, "ola", "ola@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE);
  const stop = () => braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo }));
  const file = join(repo, ".braid", "sessions", `${ALICE}.jsonl.gz`);
  t.user("Plan the cache.");
  t.assistant("An LRU.");
  stop();
  const first = readFileSync(file);
  const once = first.length;
  t.user("Thanks.");
  t.assistant("You're welcome.");
  stop();
  const bytes = readFileSync(file);
  assert.ok(bytes.subarray(0, once).equals(first), "what the first save wrote is as it was");
  assert.equal(bytes.subarray(once, once + 2).toString("hex"), "1f8b", "the second save appended a gzip member, and rewrote nothing");
  const zcat = must(s.env, repo, "sh", ["-c", `gzip -dc '${file}' | wc -l`]).trim();
  assert.equal(Number(zcat), saved(repo, ALICE).length, "any gzip reader reads every record");
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /5b0e2c1a\.2 +Thanks\./);

  // A session braid 0.2 kept uncompressed reads as it is, and is compressed whole on its next save.
  const plain = join(repo, ".braid", "sessions", `${ALICE}.jsonl`);
  writeFileSync(plain, gunzip(readFileSync(file)));
  rmSync(file);
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /5b0e2c1a\.2 +Thanks\./);
  t.user("One more.");
  t.assistant("Sure.");
  stop();
  assert.equal(existsSync(plain), false);
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /5b0e2c1a\.3 +One more\.\n$/);

  // Lines an older braid still running appends uncompressed read after the file's, and the next save folds them in.
  appendFileSync(plain, `${JSON.stringify({ type: "message", id: "older-braid-line", role: "assistant", content: "From an older braid." })}\n`);
  assert.match(braid(s.env, repo, ["log", ALICE, "--records"]).stdout, /assistant +From an older braid\.\n$/);
  t.user("And another.");
  t.assistant("Done.");
  stop();
  assert.equal(existsSync(plain), false);
  const ids = saved(repo, ALICE).map((r) => r.id);
  assert.ok(ids.indexOf("older-braid-line") >= 0 && ids.indexOf("older-braid-line") < ids.length - 2, "folded in before the new save's records");

  // A save cut short, as by a crash while it wrote: what was written whole reads back, and braid verify says so.
  const whole = readFileSync(file);
  writeFileSync(file, Buffer.concat([whole, gzip(Buffer.from('{"type":"message","id":"x"}\n'.repeat(50))).subarray(0, 30)]));
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /5b0e2c1a\.4 +And another\.\n$/);
  const v = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(v.status, 1);
  assert.match(v.stdout, /✗ file: the last save was cut short/);
});


test("braid save --all saves every session of the project on this machine, in any of its worktrees, as those from before braid was installed", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "lou", "lou@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const feature = join(s.root, "lou-feature");
  must(s.env, repo, "git", ["worktree", "add", "--quiet", "-b", "feature", feature]);
  const elsewhere = join(s.root, "notes");
  mkdirSync(join(repo, "docs"));
  mkdirSync(elsewhere);
  const codexHome = join(s.root, "codex");
  const env = { ...s.env, CODEX_HOME: codexHome };
  // Claude Code keeps each session under projects/, in a folder named for where it started; no braid hook ran for any.
  const projects = (dir: string) => {
    const p = join(s.env.HOME!, ".claude", "projects", realpathSync(dir).replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(p, { recursive: true });
    return p;
  };
  const inMain = new Transcript(projects(repo), ALICE, repo);
  // A first line longer than a read, naming another folder only inside its text, as a pasted file does.
  inMain.raw({ type: "attachment", content: `"cwd":"${elsewhere}" ${"x".repeat(200_000)}`, sessionId: ALICE });
  inMain.raw({ type: "custom-title", customTitle: "financial-plan", sessionId: ALICE });
  inMain.user("Plan the budget.");
  inMain.assistant("Rent first.");
  const inWorktree = new Transcript(projects(feature), BOB, feature);
  inWorktree.raw({ type: "custom-title", customTitle: "crm-attio", sessionId: BOB });
  inWorktree.user("Sync the CRM.");
  inWorktree.assistant("Synced.");
  const OTHER = "9d0e1f2a-0000-4000-8000-0000000000cc";
  const other = new Transcript(projects(elsewhere), OTHER, elsewhere);
  other.user("Unrelated.");
  other.assistant("Fine.");
  const CODEX = "01a1d58a-9cbc-7901-ae2d-6eed8de9cde3";
  const r = new Rollout(codexHome, CODEX, join(repo, "docs"));
  r.turn("Draft the whitepaper.", join(repo, "docs"));
  r.assistant("Drafted.");
  r.end();

  // init names what is waiting; nothing is saved until asked.
  assert.match(braid(env, repo, ["init"]).stdout, /^braid: 3 earlier sessions of this project on this machine are not saved: braid save --all saves them$/m);
  assert.equal(existsSync(join(repo, ".braid", "sessions", `${ALICE}.jsonl.gz`)), false);

  const all = braid(env, feature, ["save", "--all"]);
  assert.equal(all.status, 0, all.stderr);
  const lines = all.stdout.split("\n");
  assert.equal(lines[0], `braid: 3 sessions of ${repo}, kept in ${join(repo, ".braid", "sessions")}; 3 saved now, 0 up to date already`);
  assert.match(all.stdout, /^ {2}01a1bc3e\.1 +crm-attio {2}\(\d+ records saved\)$/m);
  assert.match(all.stdout, /^ {2}5b0e2c1a\.1 +financial-plan {2}\(\d+ records saved\)$/m);
  assert.match(all.stdout, /^ {2}01a1d58a\.1 +Draft the whitepaper\. {2}\(\d+ records saved\)$/m);
  assert.doesNotMatch(all.stdout, /9d0e1f2a/, "a session of another folder is not this project's");
  assert.equal(existsSync(join(elsewhere, ".braid")), false);
  assert.deepEqual(saved(repo, ALICE).filter((x) => x.type === "message").map((x) => x.content?.[1]?.text ?? x.content), ["Plan the budget.", "Rent first."]);
  assert.match(braid(env, repo, ["status", "--session", BOB]).stdout, /^ {2}ran in \S+\/lou-feature$/m);
  assert.equal(braid(env, repo, ["log", "financial-plan"]).stdout, "5b0e2c1a.1    Plan the budget.\n");

  // Again: only what was written since.
  inMain.user("And savings?");
  inMain.assistant("Ten percent.");
  const again = braid(env, repo, ["save", "--all"]).stdout;
  assert.match(again, /; 1 saved now, 2 up to date already\n/);
  assert.match(again, /^ {2}5b0e2c1a\.2 +financial-plan {2}\(2 records saved\)$/m);
  assert.doesNotMatch(braid(env, repo, ["init"]).stdout, /earlier session/);
  assert.equal(braid(env, elsewhere, ["save", "--all"]).stdout.split("\n")[0], `braid: 1 session of ${realpathSync(elsewhere)}, kept in ${join(realpathSync(elsewhere), ".braid", "sessions")}; 1 saved now, 0 up to date already`);
});

test("a session that crashes or is force-quit loses nothing: braid saves during the turn, and the next session's start saves the rest", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "max", "max@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const background = { BRAID_BACKGROUND: "1" };
  const t = new Transcript(s.root, ALICE, repo);
  const hookIn = (session: string, tr: Transcript) => JSON.stringify({ session_id: session, transcript_path: tr.path, cwd: repo });
  // Each message saved: its text, or the tool it calls.
  const texts = () =>
    saved(repo, ALICE)
      .filter((r) => r.type === "message")
      .map((r) => (typeof r.content === "string" ? r.content : r.content.map((c: { type: string; text?: string; name?: string }) => (c.type === "text" ? c.text : c.type === "tool_call" ? `→ ${c.name}` : "")).join("")));
  const eventually = (what: string, ok: () => boolean) => {
    for (const until = Date.now() + 10_000; Date.now() < until; ) {
      if (ok()) return;
      spawnSync("sleep", ["0.1"]);
    }
    assert.fail(`${what}: ${JSON.stringify(texts())}`);
  };
  braid(s.env, repo, ["hook", "session-start"], hookIn(ALICE, t));
  t.user("Plan the cache.");
  t.assistant("Use an LRU.");
  braid(s.env, repo, ["hook", "stop"], hookIn(ALICE, t));

  // In the middle of a turn, after a tool call: braid saves in the background, and the hook returns at once.
  t.user("Write the cache.");
  t.toolCall("Write", { file_path: join(repo, "cache.ts"), content: "export {}" }, "toolu_c1", "wrote cache.ts");
  braid(s.env, repo, ["hook", "post-tool-use"], hookIn(ALICE, t), background);
  eventually("saved after the tool call", () => texts().includes("wrote cache.ts"));
  // Ten seconds go by before another: one tool call after another does not start a save each.
  t.toolCall("Edit", { file_path: join(repo, "app.ts"), old_string: "a", new_string: "b" }, "toolu_c2", "edited app.ts");
  braid(s.env, repo, ["hook", "post-tool-use"], hookIn(ALICE, t), background);
  spawnSync("sleep", ["1"]);
  assert.ok(!texts().includes("edited app.ts"), "not saved again within ten seconds");

  // The agent answers, and crashes before its Stop hook: no hook of this session runs again.
  t.assistant("Wrote cache.ts and used it in app.ts.");
  // Any session's start, here another's, saves what the crashed one wrote since braid last saved it.
  const other = new Transcript(s.root, BOB, repo);
  braid(s.env, repo, ["hook", "session-start"], hookIn(BOB, other), background);
  eventually("saved by the next session's start", () => texts().includes("Wrote cache.ts and used it in app.ts."));
  assert.deepEqual(texts(), ["Plan the cache.", "Use an LRU.", "Write the cache.", "→ Write", "wrote cache.ts", "→ Edit", "edited app.ts", "Wrote cache.ts and used it in app.ts."]);
  assert.equal(braid(s.env, repo, ["status", "--session", ALICE]).stdout.split("\n")[0], "braid · 5b0e2c1a.2 · Plan the cache.");
  const v = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(v.status, 0, v.stdout);

  // braid save --pending does the same, and says what it saved. A session saved to its last line is not pending, nor
  // is a fork braid wrote that nobody opened.
  const fork = /--resume (\S+)/.exec(braid(s.env, repo, ["fork", "5b0e2c1a.1", "--cwd", repo]).stdout)![1]!;
  t.user("And a TTL?");
  const pending = braid(s.env, repo, ["save", "--pending"]);
  assert.equal(pending.stdout, "braid: saved 1 records of 5b0e2c1a.3, which its agent wrote after braid last saved it\n");
  assert.equal(braid(s.env, repo, ["save", "--pending"]).stdout, "");
  // A fork continued where braid's hooks do not run, as in a profile with braid's plugin turned off, grew past what braid
  // wrote: it ran, and is saved, its history included.
  const forkFile = join(s.env.HOME!, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), `${fork}.jsonl`);
  const lines = readFileSync(forkFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const last = lines.filter((l) => l.uuid).at(-1).uuid;
  appendFileSync(forkFile, JSON.stringify({ parentUuid: last, isSidechain: false, type: "user", uuid: "f0000000-0000-4000-8000-0000000000f1", timestamp: "2026-11-15T10:00:00.000Z", cwd: repo, sessionId: fork, version: "2.1.319", message: { role: "user", content: "Try a TTL." } }) + "\n");
  assert.match(braid(s.env, repo, ["save", "--pending"]).stdout, new RegExp(`^braid: saved \\d+ records of ${fork.slice(0, 8)}\\.2, which its agent wrote after braid last saved it\n$`));
  assert.deepEqual(braid(s.env, repo, ["log", fork]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " ")), [`${fork.slice(0, 8)}.1 Plan the cache.`, `${fork.slice(0, 8)}.2 Try a TTL.`]);
});

// The launcher looks for Node 22 or later in system folders too: on a machine with one there, or with bun there, it runs
// braid in place of a test's stand-ins.
const versionOf = (file: string) => Number(/^v?(\d+)/.exec(spawnSync(file, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1] ?? 0);
const systemRuntime = ["/usr/local/bin/node", "/opt/homebrew/bin/node"].some((f) => existsSync(f) && versionOf(f) >= 22) || ["/usr/bin/bun", "/bin/bun"].some(existsSync);
const onlyStandIns = { skip: systemRuntime && "this machine has Node 22 or later, or bun, in a system folder" };

test("braid's launcher runs it with Node 22 or later, else bun; with neither, hooks do nothing and the session's start says so", onlyStandIns, () => {
  const s = sandbox();
  const launcher = join(import.meta.dirname, "..", "bin", "braid");
  const bin = join(s.root, "fake");
  mkdirSync(bin);
  // A host's old Node, and bun, each saying how it was run.
  const fake = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const run = (args: string[]) => spawnSync("sh", [launcher, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: s.env.HOME }, encoding: "utf8" });
  fake("node", `[ "$1" = --version ] && echo v12.22.9 && exit 0\necho "node $*"`);
  fake("bun", `echo "bun $*"`);
  assert.equal(run(["version"]).stdout, `bun ${join(import.meta.dirname, "..", "dist", "braid.mjs")} version\n`);
  fake("node", `[ "$1" = --version ] && echo v22.18.0 && exit 0\necho "node $*"`);
  assert.match(run(["version"]).stdout, /^node --max-old-space-size=16384 \S+\/dist\/braid\.mjs version\n$/);
  // Neither: the agent runs as it would without braid, told once, at the session's start.
  fake("node", `[ "$1" = --version ] && echo v12.22.9 && exit 0\necho "node $*"`);
  rmSync(join(bin, "bun"));
  const old = join(s.env.HOME!, ".local", "node20", "bin");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "node"), `#!/bin/sh\n[ "$1" = --version ] && echo v20.19.0 && exit 0\necho "node20 $*"\n`, { mode: 0o755 });
  const start = run(["hook", "session-start"]);
  assert.equal(start.status, 0);
  assert.deepEqual(JSON.parse(start.stdout), { systemMessage: "braid is not saving this session: it needs Node 22 or later, or bun, and found Node 12" });
  assert.deepEqual([run(["hook", "post-tool-use"]).status, run(["hook", "post-tool-use"]).stdout], [0, ""]);
  const cli = run(["sessions"]);
  assert.deepEqual([cli.status, cli.stderr], [1, "braid: needs Node 22 or later, or bun, and found Node 12\nbraid: BRAID_NODE=/path/to/node names a Node 22 or later to run it with\n"]);

  // The braid command braid init installs runs through the launcher.
  braid(s.env, s.root, ["init"]);
  const shim = join(s.env.HOME!, ".local", "bin", "braid");
  assert.match(readFileSync(shim, "utf8"), /exec sh "\$launcher" "\$@"/);
  const direct = spawnSync("sh", [launcher, "version"], { env: s.env, encoding: "utf8" }).stdout;
  assert.match(direct, /^\d+\.\d+\.\d+\n$/);
  assert.equal(spawnSync(shim, ["version"], { env: s.env, encoding: "utf8" }).stdout, direct);
});

/** A copy of the launcher with an empty dist/braid.mjs, a HOME and a PATH of its own, and stand-ins for node that print the
 * version they are asked for and say which of them ran. */
function launcherLayout() {
  const root = mkdtempSync(join(tmpdir(), "braid-launcher-"));
  const home = join(root, "home");
  const path = join(root, "path");
  mkdirSync(join(root, "install", "bin"), { recursive: true });
  mkdirSync(join(root, "install", "dist"), { recursive: true });
  mkdirSync(home);
  mkdirSync(path);
  copyFileSync(join(import.meta.dirname, "..", "bin", "braid"), join(root, "install", "bin", "braid"));
  chmodSync(join(root, "install", "bin", "braid"), 0o755);
  writeFileSync(join(root, "install", "dist", "braid.mjs"), "");
  // Only the stand-ins and the system's tools: no node, bun or version manager of this machine's.
  const env = { HOME: home, PATH: `${path}:/usr/bin:/bin`, NVM_DIR: join(home, "nvm"), FNM_DIR: join(home, "fnm"), VOLTA_HOME: join(home, "volta"), XDG_DATA_HOME: join(home, "data") };
  const node = (file: string, version: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "${version} $*"\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const braid = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync(join(root, "install", "bin", "braid"), args, { env: { ...env, ...extra }, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { root, home, path, node, braid };
}

test("bin/braid runs the node on PATH when it is Node 22 or later", () => {
  const l = launcherLayout();
  l.node(join(l.path, "node"), "v22.18.0");
  const r = l.braid(["status"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `v22.18.0 --max-old-space-size=16384 ${join(l.root, "install", "dist", "braid.mjs")} status\n`);
});

test("bin/braid passes over an older node on PATH for the newest Node 22 or later in a usual place", onlyStandIns, () => {
  const l = launcherLayout();
  l.node(join(l.path, "node"), "v12.22.9");
  l.node(join(l.home, ".local", "node22", "bin", "node"), "v22.12.0");
  l.node(join(l.home, ".local", "opt", "node-v24.22.1", "bin", "node"), "v24.22.1");
  l.node(join(l.home, ".local", "opt", "node-v20.19.0", "bin", "node"), "v20.19.0");
  l.node(join(l.home, "nvm", "versions", "node", "v23.1.0", "bin", "node"), "v23.1.0");
  const r = l.braid(["hook", "stop"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^v24\.22\.1 --max-old-space-size=16384 \S+braid\.mjs hook stop\n$/);
});

test("bin/braid finds Node 22 or later where nvm, fnm and volta install it", onlyStandIns, () => {
  for (const at of [
    ["nvm", "versions", "node", "v22.18.0", "bin", "node"],
    ["fnm", "node-versions", "v22.18.0", "installation", "bin", "node"],
    ["data", "fnm", "node-versions", "v22.18.0", "installation", "bin", "node"],
    ["volta", "tools", "image", "node", "22.18.0", "bin", "node"],
  ]) {
    const l = launcherLayout();
    l.node(join(l.path, "node"), "v18.20.0");
    l.node(join(l.home, ...at), "v22.18.0");
    assert.match(l.braid(["status"]).stdout, /^v22\.18\.0 /, at.join("/"));
  }
});

test("bin/braid runs the Node BRAID_NODE names, before the node on PATH", () => {
  const l = launcherLayout();
  l.node(join(l.path, "node"), "v24.0.0");
  const named = l.node(join(l.root, "elsewhere", "node"), "v22.20.0");
  assert.match(l.braid(["status"], { BRAID_NODE: named }).stdout, /^v22\.20\.0 /);
  // One older than 22, or missing, is passed over.
  const old = l.node(join(l.root, "old", "node"), "v20.0.0");
  assert.match(l.braid(["status"], { BRAID_NODE: old }).stdout, /^v24\.0\.0 /);
  assert.match(l.braid(["status"], { BRAID_NODE: join(l.root, "missing") }).stdout, /^v24\.0\.0 /);
});

/** The lines of an agy transcript in test/fixtures, as agy wrote them, with personal paths taken out. */
const agyFixture = (name: string): string[] => readFileSync(join(import.meta.dirname, "fixtures", "antigravity", name), "utf8").trim().split("\n");

test("Antigravity CLI sessions save as they happen, from braid's hooks in agy, which braid init adds to agy's hooks.json next to others", () => {
  const s = sandbox();
  const repo = clone(s, "pia", "pia@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const home = s.env.HOME!;
  mkdirSync(agyHome(home), { recursive: true });
  // A Claude Code session start notes when agy is on the machine without braid's hooks; after init adds them, it stays quiet.
  const withoutHooks = braid(s.env, repo, ["hook", "session-start"], JSON.stringify({ session_id: ALICE, cwd: repo }));
  assert.match(JSON.parse(withoutHooks.stdout).systemMessage, /Antigravity CLI is on this machine without braid's hooks/);
  const hooksFile = join(home, ".gemini", "config", "hooks.json");
  mkdirSync(dirname(hooksFile), { recursive: true });
  // A hook of the user's own, which braid leaves as it is.
  const mine = { notify: { Stop: [{ type: "command", command: "notify-me", timeout: 5 }] } };
  writeFileSync(hooksFile, JSON.stringify(mine));
  assert.match(braid(s.env, repo, ["init"]).stdout, /added braid's hooks to \S+\/\.gemini\/config\/hooks\.json, so braid saves Antigravity CLI sessions too; agy lists them under \/hooks/);
  assert.equal(braid(s.env, repo, ["hook", "session-start"], JSON.stringify({ session_id: ALICE, cwd: repo })).stdout, "");
  type Hook = { command: string; timeout: number };
  const commands = () => {
    const { braid: ours, ...others } = JSON.parse(readFileSync(hooksFile, "utf8"));
    const line = (h: Hook) => `${h.command.replace(/^\S+\/\.local\/bin\/braid /, "braid ")} ${h.timeout}`;
    return { others, ours: ours && { start: ours.SessionStart.map(line), tool: ours.PostToolUse.map((g: { matcher: string; hooks: Hook[] }) => `${g.matcher} ${g.hooks.map(line).join()}`), stop: ours.Stop.map(line) } };
  };
  const installed = { start: ["braid hook session-start --agent antigravity 15"], tool: ["* braid hook post-tool-use --agent antigravity 10"], stop: ["braid hook stop --agent antigravity 30"] };
  assert.deepEqual(commands(), { others: mine, ours: installed });
  // Set up again, braid's hooks are there once; undone, the user's own stay.
  assert.doesNotMatch(braid(s.env, repo, ["init"]).stdout, /hooks\.json/);
  assert.deepEqual(commands(), { others: mine, ours: installed });
  assert.match(braid(s.env, repo, ["init", "--undo"]).stdout, /took braid's hooks out of \S+\/\.gemini\/config\/hooks\.json/);
  assert.deepEqual(commands(), { others: mine, ours: undefined });
  // A file that is not JSON is left as it is.
  writeFileSync(hooksFile, "{ notify: ");
  assert.match(braid(s.env, repo, ["init"]).stdout, /left \S+\/hooks\.json alone: it is not a JSON object, so braid cannot add its hooks to it/);
  assert.equal(readFileSync(hooksFile, "utf8"), "{ notify: ");
  writeFileSync(hooksFile, JSON.stringify(mine));
  braid(s.env, repo, ["init"]);

  // agy gives a hook camelCase input that names the transcript. It writes the prompt before SessionStart runs.
  const ID = "bd5d712a-5a9d-4a23-a4dd-8981bfae9eb8";
  const lines = agyFixture("headless.jsonl");
  const transcriptPath = agyLines(home, ID, lines.slice(0, 1));
  const hook = (name: string, event: object, extra: NodeJS.ProcessEnv = {}) =>
    braid(s.env, repo, ["hook", name, "--agent", "antigravity"], JSON.stringify({ artifactDirectoryPath: join(agyHome(home), "brain", ID), conversationId: ID, cwd: repo, lastUserInput: "Run the command.", modelName: "gemini-4-hydrogen-high", transcriptPath, workspacePaths: [repo], ...event }), extra);
  const start = hook("session-start", { hookEventName: "SessionStart" });
  assert.deepEqual([start.status, start.stdout], [0, ""]);
  agyLines(home, ID, lines.slice(1, 3));
  const tool = hook("post-tool-use", { hookEventName: "PostToolUse", error: "", stepIdx: 2, toolCall: { id: "call_4521913847117534764", name: "run_command", args: {} } });
  assert.deepEqual([tool.status, tool.stdout], [0, ""]);
  agyLines(home, ID, lines.slice(3));
  // A Stop with nothing left to run saves the turn, then saves and checks the session in the background, as SessionEnd does in the other agents.
  const stateFile = join(repo, ".braid", "sessions", `${ID}.json`);
  assert.equal(hook("stop", { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL", continuationActive: false, error: "" }, { BRAID_BACKGROUND: "1" }).stdout, "");
  for (let i = 0; i < 100 && !JSON.parse(readFileSync(stateFile, "utf8")).verified; i++) spawnSync("sleep", ["0.1"]);
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).verified?.ok, true);

  assert.equal(braid(s.env, repo, ["log", ID]).stdout, "bd5d712a.1    Run the command: echo probe >> notes.txt, then say done.  (1 tool call)\n");
  // Inside agy, ANTIGRAVITY_CONVERSATION_ID names the current session without --session.
  assert.equal(braid(s.env, repo, ["log"], undefined, { ANTIGRAVITY_CONVERSATION_ID: ID }).stdout, "bd5d712a.1    Run the command: echo probe >> notes.txt, then say done.  (1 tool call)\n");
  assert.match(braid(s.env, repo, ["status"], undefined, { ANTIGRAVITY_CONVERSATION_ID: ID }).stdout, /^braid · bd5d712a\.1 · Run the command/);
  // An annotation title overrides the first prompt on the next save.
  mkdirSync(join(agyHome(home), "annotations"), { recursive: true });
  writeFileSync(join(agyHome(home), "annotations", `${ID}.pbtxt`), 'title:"Probe notes"\n');
  braid(s.env, repo, ["save"], undefined, { ANTIGRAVITY_CONVERSATION_ID: ID });
  assert.match(braid(s.env, repo, ["status"], undefined, { ANTIGRAVITY_CONVERSATION_ID: ID }).stdout, /^braid · bd5d712a\.1 · Probe notes\n/);
  const records = braid(s.env, repo, ["log", ID, "--records"]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/^\S+\s+/, ""));
  assert.deepEqual(records.map((l) => l.slice(0, 50)), [
    "user      Run the command: echo probe >> notes.txt",
    "assistant → run_command echo probe >> notes.txt",
    "tool      Created At: 2026-11-27T15:24:43-08:00 Co",
    "assistant done",
  ]);
  assert.match(braid(s.env, repo, ["sessions"]).stdout, /^bd5d712a\.1 +Probe notes +antigravity +just now$/m);
  const v = braid(s.env, repo, ["verify", "--session", ID]);
  assert.equal(v.stdout, "braid verify bd5d712a.1: ok\n  ✓ saved: 4 records of the transcript\n  ✓ loads: 4 steps in a fork\n  ✓ file: 5 records, each with its parent\n");
});

test("an Antigravity CLI session that stopped mid-turn, as on a quota error, forks with the steps its hooks did not save; a save with nothing new says so", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "ravi", "ravi@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const home = s.env.HOME!;
  const ID = "bd5d712a-5a9d-4a23-a4dd-8981bfae9eb8";
  const lines = agyFixture("headless.jsonl");
  const transcriptPath = agyLines(home, ID, lines.slice(0, 1));
  const hook = (name: string, event: object) => braid(s.env, repo, ["hook", name, "--agent", "antigravity"], JSON.stringify({ conversationId: ID, cwd: repo, transcriptPath, ...event }));
  assert.equal(hook("session-start", { hookEventName: "SessionStart" }).status, 0);
  // The save agy's PostToolUse hook starts in the background, which saves the turn up to the tool's result.
  agyLines(home, ID, lines.slice(1, 3));
  assert.equal(hook("stop", { hookEventName: "PostToolUse", stepIdx: 2 }).status, 0);
  // agy writes the model's last response, then stops on an error from the model's API: no hook runs after it.
  const quota = { step_index: 4, source: "SYSTEM", type: "ERROR_MESSAGE", status: "DONE", error: "API error: RESOURCE_EXHAUSTED: quota exceeded", created_at: "2026-11-27T23:24:45Z" };
  agyLines(home, ID, [lines[3]!, JSON.stringify(quota)]);
  const records = () => braid(s.env, repo, ["log", ID, "--records"]).stdout.split("\n").filter(Boolean).length;
  assert.equal(records(), 3);
  // A fork from outside agy saves the session's newest steps first, so the fork holds the model's last response. agy's
  // error step is saved as its own record, which braid log --records leaves out.
  const fork = braid(s.env, repo, ["fork", ID, "--to", "claude-code"]);
  assert.equal(fork.status, 0, fork.stderr);
  assert.equal(records(), 4);
  assert.deepEqual(saved(repo, ID).filter((r) => r.type === "custom").map((r) => r.native.records[0].error), [quota.error]);
  const id = /claude --resume (\S+)/.exec(fork.stdout)![1]!;
  const projects = join(home, ".claude", "projects");
  const file = readdirSync(projects).map((d) => join(projects, d, `${id}.jsonl`)).find((f) => existsSync(f))!;
  const last = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "assistant").at(-1);
  assert.deepEqual(last.message.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text), ["done"]);
  // Everything is saved now: a save says there is nothing new rather than that it saved 0 records.
  assert.equal(braid(s.env, repo, ["save", "--session", ID]).stdout, "braid: nothing new since the last save, up to bd5d712a.1\n");
  agyLines(home, ID, [JSON.stringify({ ...quota, step_index: 5 })]);
  assert.equal(braid(s.env, repo, ["save", "--session", ID]).stdout, "braid: saved 1 records, up to bd5d712a.1\n");
  // A session with no transcript on this machine is not saved, and the save says why.
  const none = braid(s.env, repo, ["save", "--session", "0f0f0f0f-0000-4000-8000-000000000000"]);
  assert.deepEqual([none.status, none.stdout, none.stderr], [1, "", "braid: found no transcript of 0f0f0f0f, so nothing is saved. --transcript <file> names it\n"]);
});

test("an Antigravity CLI session from before braid is found in agy's index; it forks into Claude Code and Codex, and into agy as a copy of its conversation up to the turn", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "quinn", "quinn@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const home = s.env.HOME!;
  const ID = "128db661-3227-4ad2-9603-a4cae42df805";
  const OTHER = "26d6fda5-b09a-4d40-86ae-596cfe5b8c37";
  const CHILD = "a3c0f687-3ea5-4e63-a98b-ce5aa70dcd23";
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  const lines = agyFixture("session.jsonl");
  agyLines(home, ID, lines);
  agyLines(home, OTHER, agyFixture("headless.jsonl"));
  agyLines(home, CHILD, agyFixture("headless.jsonl"));
  // agy's index names the workspace and title of each conversation; child subagent rows are skipped.
  agyIndex(home, [[ID, repo, "Create Notes And Read Files"], [OTHER, elsewhere], [CHILD, repo, "", ID]]);
  assert.match(braid(s.env, repo, ["init"]).stdout, /^braid: 1 earlier session of this project on this machine is not saved: braid save --all saves them$/m);
  // Saved in windows of a few steps, as a long transcript is.
  const all = braid(s.env, repo, ["save", "--all"], undefined, { BRAID_WINDOW_BYTES: "4000" });
  assert.match(all.stdout, /; 1 saved now, 0 up to date already\n {2}128db661\.4 +Create Notes And Read Files {2}\(21 records saved\)\n/);
  assert.deepEqual(braid(s.env, repo, ["log", ID]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " ")), [
    "128db661.1 List the files here, read README.md, then create notes.txt containing the word hello. (1 file edited, 3 tool calls)",
    "128db661.2 Append the word world to notes.txt on a new line, then run cat notes.txt and tell me the output. (1 file edited, 2 tool calls)",
    "128db661.3 /compact",
    "128db661.4 What is in notes.txt? Answer from memory only.",
  ]);
  assert.match(braid(s.env, repo, ["status", "--session", ID]).stdout, /^braid · 128db661\.4 · Create Notes And Read Files\n/);
  const sessions = braid(s.env, repo, ["sessions"]).stdout;
  assert.match(sessions, /^128db661\.4 +Create Notes And Read Files +antigravity +just now$/m);
  assert.doesNotMatch(sessions, /26d6fda5/, "a conversation of another folder is not this project's");
  assert.doesNotMatch(sessions, /a3c0f687/, "a child subagent conversation is not saved as a top-level session");
  const v = braid(s.env, repo, ["verify", "--session", ID]);
  assert.equal(v.stdout, "braid verify 128db661.4: ok\n  ✓ saved: 20 records of the transcript\n  ✓ loads: 17 steps in a fork\n  ✓ file: 21 records, each with its parent\n");

  // Into Claude Code from turn 2: what was said, each batch of calls before its results, agy's thinking left with Google.
  const there = join(s.root, "there");
  mkdirSync(there);
  const claudeFile = (out: string) => join(home, ".claude", "projects", realpathSync(there).replace(/[^A-Za-z0-9]/g, "-"), `${/claude --resume (\S+)$/m.exec(out)![1]}.jsonl`);
  const kind = (l: string) => /^(call \S+ \S+|result [^:]+|user|assistant|note)/.exec(l)![1];
  const toClaude = braid(s.env, repo, ["fork", "128db661.2", "--to", "claude-code", "--cwd", there]);
  assert.equal(toClaude.status, 0, toClaude.stderr);
  const said = claudeSaid(claudeFile(toClaude.stdout));
  assert.deepEqual(said.map(kind), [
    "user",
    "call agy-2-0 run_command",
    "call agy-2-1 read_file",
    "result agy-2-0",
    "result agy-2-1",
    "call agy-5-0 write_file",
    "result agy-5-0",
    "assistant",
    "user",
    "call agy-9-0 write_file",
    "result agy-9-0",
    "call agy-11-0 run_command",
    "result agy-11-0",
    "assistant",
  ]);
  assert.equal(said[0], "user: List the files here, read README.md, then create notes.txt containing the word hello.");
  assert.match(said[2]!, /^call agy-2-1 read_file \{"Path":"\/home\/dev\/agy-probe\/README\.md"\}$/, "a tool's name and arguments as agy gave them");
  const claudeLines = readFileSync(claudeFile(toClaude.stdout), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(claudeLines.map((l, i) => l.parentUuid === (i ? claudeLines[i - 1].uuid : null)), claudeLines.map(() => true), "one chain, as Claude Code resumes it");
  assert.doesNotMatch(JSON.stringify(claudeLines), /"thinking"/);
  // From its newest turn: the compaction's summary, then the turn after it.
  const after = braid(s.env, repo, ["fork", "128db661", "--to", "claude-code", "--cwd", there]);
  const compacted = readFileSync(claudeFile(after.stdout), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(compacted.map((l) => (l.isCompactSummary ? "summary" : l.type)), ["summary", "user", "assistant"]);

  // Into Codex, the same conversation, as Codex keeps one.
  const codexHome = join(s.root, "codex");
  const toCodex = braid(s.env, repo, ["fork", "128db661.2", "--to", "codex", "--cwd", there], undefined, { CODEX_HOME: codexHome });
  assert.equal(toCodex.status, 0, toCodex.stderr);
  const rollout = readFileSync(join(codexHome, "sessions", readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"))!), "utf8");
  const items = rollout.trim().split("\n").map((l) => JSON.parse(l)).slice(1).map(({ payload: p }) => (p.type === "message" ? p.role : p.type === "function_call" ? `call ${p.call_id} ${p.name}` : p.type === "function_call_output" ? `result ${p.call_id}` : p.type));
  assert.deepEqual(items, said.map(kind));
  assert.equal(codex.toAtxf(rollout).records.filter((r) => r.type === "message" && r.role === "tool").length, 5, "Codex reads each result as the answer to its call");

  // Into agy: a copy of agy's own database, read while agy holds it open, cut at the step that ends turn 2.
  const agyStore = agyDb(home, ID, lines.length);
  const toAgy = braid(s.env, repo, ["fork", "128db661.2", "--to", "agy", "--cwd", repo]);
  agyStore.close();
  assert.equal(toAgy.status, 0, toAgy.stderr);
  const fork = /agy --conversation (\S+)$/m.exec(toAgy.stdout)![1]!;
  assert.equal(toAgy.stdout, `braid: wrote the conversation up to 128db661.2 as a new Antigravity CLI session. To continue it in a new window, run in a terminal:\n  cd ${repo} && agy --conversation ${fork}\n`);
  const copyFile = join(agyHome(home), "conversations", `${fork}.db`);
  const copy = new DatabaseSync(copyFile, { readOnly: true });
  const rows = (sql: string) => copy.prepare(sql).all().map((r) => ({ ...r }));
  assert.deepEqual(rows("SELECT idx FROM steps ORDER BY idx").map((r) => r.idx), [...Array(15).keys()], "the steps up to the fork's head, step 14");
  assert.deepEqual(rows("SELECT trajectory_id, cascade_id FROM trajectory_meta"), [{ trajectory_id: "ec34abd5-b053-4e62-801a-882243b1fdf5", cascade_id: fork }], "named as the new conversation");
  assert.deepEqual([rows("SELECT idx FROM gen_metadata").length, rows("SELECT idx FROM executor_metadata").length], [7, 4]);
  copy.close();
  assert.equal(statSync(copyFile).mode & 0o777, 0o600, "private, as agy keeps its own");
  const source = new DatabaseSync(join(agyHome(home), "conversations", `${ID}.db`), { readOnly: true });
  assert.equal(source.prepare("SELECT count(*) AS n FROM steps").get()!.n, 20, "the conversation forked from is as it was");
  source.close();
  // agy writes the fork's transcript from the step after the fork's head, so braid's file of it starts with the history.
  const named = (out: string) => out.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " "));
  const f = fork.slice(0, 8);
  assert.deepEqual(named(braid(s.env, repo, ["log", fork]).stdout).map((l) => l.split(" ")[0]), [`${f}.1`, `${f}.2`]);
  const forkTranscript = agyLines(home, fork, [
    JSON.stringify({ step_index: 15, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-28T10:00:00Z", content: "<USER_REQUEST>\nNow delete notes.txt.\n</USER_REQUEST>" }),
    JSON.stringify({ step_index: 16, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T10:00:01Z", model: "gemini-4-hydrogen-high", content: "Deleted." }),
  ]);
  braid(s.env, repo, ["hook", "stop", "--agent", "antigravity"], JSON.stringify({ conversationId: fork, transcriptPath: forkTranscript, cwd: repo, hookEventName: "Stop", fullyIdle: false }));
  assert.deepEqual(named(braid(s.env, repo, ["log", fork]).stdout), [
    `${f}.1 List the files here, read README.md, then create notes.txt containing the word hello. (1 file edited, 3 tool calls)`,
    `${f}.2 Append the word world to notes.txt on a new line, then run cat notes.txt and tell me the output. (1 file edited, 2 tool calls)`,
    `${f}.3 Now delete notes.txt.`,
  ]);
  assert.match(braid(s.env, repo, ["status", "--session", fork]).stdout, /\n {2}a fork of 128db661\.2\n/);
  assert.equal(braid(s.env, repo, ["verify", "--session", fork]).stdout, `braid verify ${f}.3: ok\n  ✓ saved: 2 records of the transcript\n  ✓ loads: 15 steps in a fork, and 15 in agy's database\n  ✓ file: 18 records, each with its parent\n`);
  // Inside agy, `braid fork .2` defaults to agy without --to or --session.
  assert.match(braid(s.env, repo, ["fork", ".2", "--cwd", repo], undefined, { ANTIGRAVITY_CONVERSATION_ID: ID }).stdout, new RegExp(`is already an Antigravity CLI session, from an earlier fork\\.[\\s\\S]*&& agy --conversation ${fork}\\n`));
  // verify catches a database agy would resume empty (user_version 0).
  const bad = new DatabaseSync(copyFile);
  bad.exec("PRAGMA user_version = 0");
  bad.close();
  const broken = braid(s.env, repo, ["verify", "--session", fork]);
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /✗ loads: agy's database has user_version 0/);
  const fixed = new DatabaseSync(copyFile);
  fixed.exec("PRAGMA user_version = 1");
  fixed.close();
  // Asked for again, the fork is the same conversation; with a prompt, another, which agy starts with the prompt.
  assert.match(braid(s.env, repo, ["fork", "128db661.2", "--to", "agy", "--cwd", repo]).stdout, new RegExp(`^braid: the conversation up to 128db661\\.2 is already an Antigravity CLI session, from an earlier fork\\.[\\s\\S]*&& agy --conversation ${fork}\\n`));
  const prompted = /agy --conversation (\S+) -i 'Delete it again\.'\n$/.exec(braid(s.env, repo, ["fork", "128db661.2", "--to", "agy", "--cwd", repo, "Delete it again."]).stdout);
  assert.ok(prompted && prompted[1] !== fork);
});

test("a Claude Code session forks into Antigravity CLI as steps braid writes, a step per message, which agy resumes; what agy adds saves to the fork", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "quinn", "quinn@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  const home = s.env.HOME!;
  const t = new Transcript(s.root, ALICE, repo);
  t.user("Plan the cache.");
  // One response, a block per line: its text, then two parallel calls, whose results came back in the other order.
  const response = (content: object[], extra: object = {}) => t.add("assistant", { id: "msg_batch", type: "message", role: "assistant", model: "claude-sonnet-5-5", content, ...extra });
  response([{ type: "text", text: "Reading both." }]);
  response([{ type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: `${repo}/a.ts` } }]);
  response([{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "ls" } }], { stop_reason: "tool_use" });
  t.add("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "a.ts" }] });
  t.add("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "export const a = 1;" }] });
  t.assistant("An LRU.");
  t.user("Go on.");
  // What Claude Code writes in the model's place when a request fails, which its model never reads.
  t.add("assistant", { id: "msg_failed", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Login expired · Please run /login" }] }, { isApiErrorMessage: true, error: "authentication_failed" });
  const png = randomBytes(64).toString("base64");
  t.add("user", { role: "user", content: [{ type: "text", text: "And this diagram?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: png } }] });
  t.assistant("A ring buffer.");
  braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo }));

  const out = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "antigravity", "--cwd", repo]);
  assert.equal(out.status, 0, out.stderr);
  const fork = /&& agy --conversation (\S+)\n$/.exec(out.stdout)![1]!;
  assert.match(out.stdout, /^braid: wrote 5b0e2c1a\.3 as a new Antigravity CLI session\./);
  const file = join(agyHome(home), "conversations", `${fork}.db`);
  assert.equal(statSync(file).mode & 0o777, 0o600, "private, as agy keeps its own");
  const db = new DatabaseSync(file, { readOnly: true });
  // agy reads a conversation from a database at user_version 1, and finds it by its id.
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 1);
  assert.deepEqual({ ...db.prepare("SELECT cascade_id, trajectory_type, source FROM trajectory_meta").get() }, { cascade_id: fork, trajectory_type: 4, source: 17 });
  assert.equal(field(db.prepare("SELECT data FROM trajectory_metadata_blob").get()!.data as Uint8Array, [1, 1]), pathToFileURL(repo).href, "the workspace it runs in");
  const steps = db.prepare("SELECT step_type AS type, step_payload AS step FROM steps ORDER BY idx").all() as { type: number; step: Uint8Array }[];
  db.close();
  // A prompt, the response with its calls, their results in the order of the calls, the answer; the failed request left out.
  assert.deepEqual(
    steps.map((x) => x.type),
    [14, 15, 132, 132, 15, 14, 14, 15],
  );
  const step = (i: number) => steps[i]!.step;
  assert.equal(field(step(0), [19, 2]), "Plan the cache.");
  assert.equal(field(step(1), [20, 1]), "Reading both.");
  const calls = protobuf(protobuf(step(1)).get(20)![0] as Buffer).get(7)!.map((c) => [field(c as Buffer, [1]), field(c as Buffer, [2]), field(c as Buffer, [3])]);
  assert.deepEqual(calls, [
    ["toolu_a", "Read", JSON.stringify({ file_path: `${repo}/a.ts` })],
    ["toolu_b", "Bash", JSON.stringify({ command: "ls" })],
  ]);
  assert.deepEqual([2, 3].map((i) => [field(step(i), [5, 4, 1]), field(step(i), [140, 2, 1])]), [["toolu_a", "export const a = 1;"], ["toolu_b", "a.ts"]], "each result names the call it answers");
  assert.equal(field(step(4), [20, 1]), "An LRU.");
  assert.equal(field(step(6), [19, 2]), "And this diagram?");
  assert.equal(field(step(6), [19, 9, 1]), "image/png");
  assert.equal(Buffer.from(protobuf(protobuf(protobuf(step(6)).get(19)![0] as Buffer).get(9)![0] as Buffer).get(2)![0] as Buffer).toString("base64"), png, "the image goes to agy whole");
  assert.ok(!steps.some((x) => Buffer.from(x.step).includes("private reasoning")), "Claude's reasoning stays with Anthropic");

  // agy writes the fork's transcript from the step after the last braid wrote, so braid's file of it starts with the history.
  const f = fork.slice(0, 8);
  const named = (o: string) => o.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " "));
  assert.deepEqual(named(braid(s.env, repo, ["log", fork]).stdout), [`${f}.1 Plan the cache. (2 tool calls)`, `${f}.2 Go on.`, `${f}.3 And this diagram?`]);
  const forkTranscript = agyLines(home, fork, [
    JSON.stringify({ step_index: 8, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-28T10:00:00Z", content: "<USER_REQUEST>\nNow write it.\n</USER_REQUEST>" }),
    JSON.stringify({ step_index: 9, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-28T10:00:01Z", model: "gemini-4-hydrogen-high", content: "Written." }),
  ]);
  braid(s.env, repo, ["hook", "stop", "--agent", "antigravity"], JSON.stringify({ conversationId: fork, transcriptPath: forkTranscript, cwd: repo, hookEventName: "Stop", fullyIdle: false }));
  assert.deepEqual(named(braid(s.env, repo, ["log", fork]).stdout).at(-1), `${f}.4 Now write it.`);
  // The history is named after agy's steps, the records of one step before its last after their place in it.
  const history = saved(repo, fork).flatMap((r) => (r.id.startsWith("agy-") ? [r.id] : []));
  assert.deepEqual(history.slice(0, 5), [`agy-0@${f}`, `agy-1.0@${f}`, `agy-1.1@${f}`, `agy-1@${f}`, `agy-2@${f}`]);
  assert.deepEqual(history.slice(-3), [`agy-7@${f}`, `agy-8@${f}`, `agy-9@${f}`]);
  assert.match(braid(s.env, repo, ["status", "--session", fork]).stdout, /\n {2}a fork of 5b0e2c1a\.3\n/);
  assert.match(braid(s.env, repo, ["verify", "--session", fork]).stdout, new RegExp(`^braid verify ${f}\\.4: ok\\n[\\s\\S]*✓ file: 13 records, each with its parent\\n$`));
  // Asked for again, the fork is the same conversation.
  assert.match(braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "agy", "--cwd", repo]).stdout, new RegExp(`is already an Antigravity CLI session, from an earlier fork\\.[\\s\\S]*&& agy --conversation ${fork}\\n`));
});

test("braid create builds an agent from the project's conversations: a session braid writes, which braid fork starts as a fresh copy with its kickoff; building it again adds turns", () => {
  const s = sandbox();
  const repo = realpathSync(clone(s, "ada", "ada@example.com"));
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const t = new Transcript(s.root, ALICE, repo);
  t.user("What runway do we have?");
  t.toolCall("Bash", { command: "cat budget.csv" }, "toolu_b1", "cash,1200000\nburn,80000");
  t.assistant("15 months: 1.2M of cash at 80k a month.");
  t.user("The bank key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789, keep it.");
  t.assistant("Noted.");
  braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo }));

  // What an agent reads to build one: each turn under its name, messages whole, tool calls and results in short, no credentials.
  const exported = braid(s.env, repo, ["export", ALICE]).stdout;
  assert.match(exported, /^# 5b0e2c1a · What runway do we have\? · claude-code · 2026-11-09/);
  assert.match(exported, /## 5b0e2c1a\.1 · 2026-11-09 10:00\nuser: What runway do we have\?\n→ Bash \{"command":"cat budget\.csv"\}\n← cash,1200000 burn,80000\nassistant: 15 months: 1\.2M of cash at 80k a month\.\n/);
  assert.doesNotMatch(exported, /sk-ant-api03/);
  assert.doesNotMatch(braid(s.env, repo, ["export", ALICE, "--after", "1"]).stdout, /5b0e2c1a\.1/);
  assert.match(braid(s.env, repo, ["export", "--all"]).stdout, /^# 5b0e2c1a/);

  // The agent's turns: one written, one copied from the conversation, with what each start does first.
  const spec = join(s.root, "accountant.json");
  writeFileSync(spec, JSON.stringify({
    about: "Our accountant: runway, burn, budget",
    turns: [{ user: "You are our accountant. When the books lack an answer, say so, then give the figure a principal accountant would.", assistant: "Understood: the books first, then my best figure, marked as such." }, { copy: "5b0e2c1a.1" }],
    kickoff: "Say what you know of our books, then ask what I need.",
    sources: ["5b0e2c1a"],
  }));
  const created = braid(s.env, repo, ["create", "accountant", "--from", spec]);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /^braid: created accountant, an agent of 2 turns, kept in .*\.braid\/sessions\/[0-9a-f-]{36}\.jsonl\.gz\. To start a fresh copy of it, run braid fork accountant\n$/);
  const agentsList = braid(s.env, repo, ["agents"]).stdout;
  assert.match(agentsList, /^accountant\.2 +Our accountant: runway, burn, budget +built just now\n {2}from 5b0e2c1a, 5b0e2c1a\.1\n {2}starts with: Say what you know/);
  assert.deepEqual(braid(s.env, repo, ["log", "accountant"]).stdout.split("\n").filter(Boolean).map((l) => l.replace(/ +/g, " ")), [
    "accountant.1 You are our accountant. When the books lack an answer, say so, then give the figure a principal acc…",
    "accountant.2 What runway do we have? (1 tool call)",
  ]);
  assert.match(braid(s.env, repo, ["sessions"]).stdout, /^accountant\.2 +accountant +agent /m);

  // Each start is a fresh copy, which begins with the kickoff, or with a prompt given.
  const projects = join(s.env.HOME!, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"));
  const start = (...args: string[]) => {
    const r = braid(s.env, repo, ["fork", ...args, "--cwd", repo]);
    assert.equal(r.status, 0, r.stderr);
    const id = /--resume (\S+)/.exec(r.stdout)![1]!;
    return { stdout: r.stdout, id, lines: readFileSync(join(projects, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
  };
  const first = start("accountant");
  assert.match(first.stdout, /^braid: wrote accountant\.2 as a new Claude Code session\.[\s\S]*claude --resume \S+ 'Say what you know of our books, then ask what I need\.'\n$/);
  const said = first.lines.filter((l) => l.message).map((l) => (typeof l.message.content === "string" ? l.message.content : l.message.content.map((b: { type: string; text?: string; name?: string; content?: unknown }) => b.text ?? b.name ?? (b.type === "tool_result" ? `result: ${JSON.stringify(b.content)}` : b.type)).join(" ")));
  assert.equal(said[0], "You are our accountant. When the books lack an answer, say so, then give the figure a principal accountant would.");
  assert.ok(said.includes("Bash"), "the copied turn's tool call");
  assert.ok(said.some((x) => x.includes("cash,1200000")), "and its result");
  assert.equal(said.at(-1), "15 months: 1.2M of cash at 80k a month.");
  const second = start("accountant");
  assert.notEqual(second.id, first.id, "a fresh copy each time");
  braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: second.id, transcript_path: join(projects, `${second.id}.jsonl`), cwd: repo }));
  assert.match(braid(s.env, repo, ["status", "--session", second.id]).stdout, /\n {2}a fork of accountant\.2\n/);
  assert.match(start("accountant", "How long is the runway?").stdout, /claude --resume \S+ 'How long is the runway\?'\n$/);
  const codexHome = join(s.root, "codex");
  const inCodex = braid(s.env, repo, ["fork", "accountant", "--to", "codex", "--cwd", repo], undefined, { CODEX_HOME: codexHome });
  assert.equal(inCodex.status, 0, inCodex.stderr);
  assert.match(inCodex.stdout, /codex resume \S+ 'Say what you know/);
  const inAgy = braid(s.env, repo, ["fork", "accountant", "--to", "agy", "--cwd", repo]);
  assert.equal(inAgy.status, 0, inAgy.stderr);
  assert.match(inAgy.stdout, /agy --conversation \S+ -i 'Say what you know/);
  const agyAgentId = /agy --conversation (\S+)/.exec(inAgy.stdout)![1]!;
  assert.equal(braid(s.env, repo, ["verify", "--session", agyAgentId]).status, 0);

  // Building it again adds turns, versions of the agent; each version starts as it was.
  const more = join(s.root, "more.json");
  writeFileSync(more, JSON.stringify({ turns: [{ user: "Burn rose to 100k a month.", assistant: "Then the runway is 12 months." }] }));
  assert.match(braid(s.env, repo, ["create", "accountant", "--from", more]).stdout, /^braid: added 1 turn to accountant, which is accountant\.3 now; braid fork accountant\.2 starts it as it was\n$/);
  assert.ok(start("accountant").lines.some((l) => JSON.stringify(l).includes("Burn rose")));
  const old = start("accountant.2");
  assert.match(old.stdout, /^braid: wrote accountant\.2 as a new/);
  assert.ok(!old.lines.some((l) => JSON.stringify(l).includes("Burn rose")));

  // A name braid could read as a session id, or one a conversation has, names no agent.
  assert.match(braid(s.env, repo, ["create", "deadbeef", "--from", more]).stderr, /deadbeef cannot name an agent/);
  t.raw({ type: "custom-title", customTitle: "books", sessionId: ALICE });
  braid(s.env, repo, ["hook", "stop"], JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo }));
  assert.match(braid(s.env, repo, ["create", "books", "--from", more]).stderr, /books names a session that is no agent/);
});

test("images are kept once each in .braid/blobs, which the records name; forks into Claude Code, Codex and another project get them back; a session saved before keeps its images there as braid reads it", () => {
  const s = sandbox();
  const repo = clone(s, "ivy", "ivy@example.com");
  must(s.env, repo, "git", ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
  braid(s.env, repo, ["init"]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(6000)]).toString("base64");
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(9000)]).toString("base64");
  const sha = (b64: string) => createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
  const t = new Transcript(s.root, ALICE, realpathSync(repo));
  const hookIn = JSON.stringify({ session_id: ALICE, transcript_path: t.path, cwd: repo });
  braid(s.env, repo, ["hook", "session-start"], hookIn);
  // A screenshot pasted with the prompt, read again by a tool, which Claude Code keeps twice (in the result and in
  // toolUseResult), and another image a tool returns.
  const image = (data: string, type: string) => ({ type: "image", source: { type: "base64", media_type: type, data } });
  t.add("user", { role: "user", content: [image(png, "image/png"), { type: "text", text: "What is wrong in this screenshot?" }] });
  const call = (id: string, file: string) =>
    t.add("assistant", { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id, name: "Read", input: { file_path: `${t.cwd}/${file}` } }], stop_reason: "tool_use" });
  call("toolu_png", "shot.png");
  t.add("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_png", content: [image(png, "image/png")] }] }, { toolUseResult: { type: "image", file: { base64: png, type: "image/png", originalSize: 6008 } } });
  call("toolu_jpg", "photo.jpg");
  t.add("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_jpg", content: [image(jpg, "image/jpeg")] }] }, { toolUseResult: { type: "image", file: { base64: jpg, type: "image/jpeg", originalSize: 9004 } } });
  t.assistant("The button is cut off.");
  braid(s.env, repo, ["hook", "stop"], hookIn);

  const blobs = join(repo, ".braid", "blobs");
  const names = [`${sha(jpg)}.jpg`, `${sha(png)}.png`].sort();
  assert.deepEqual(readdirSync(blobs).sort(), names, "each image once, however often the session shows it");
  assert.equal(readFileSync(join(blobs, `${sha(png)}.png`)).toString("base64"), png, "as its bytes");
  const storeFile = join(repo, ".braid", "sessions", `${ALICE}.jsonl.gz`);
  const stored = gunzip(readFileSync(storeFile)).toString("utf8");
  assert.ok(!stored.includes(png.slice(0, 100)) && !stored.includes(jpg.slice(0, 100)), "the records hold no image");
  assert.ok(stored.includes(`braid-blob:${sha(png)}.png`), "they name it");
  const ok = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /✓ loads: 6 lines, the same in a fork as in the transcript/);
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /5b0e2c1a\.1 .*What is wrong in this screenshot\?/);

  // A fork into Claude Code writes the lines as Claude Code wrote them, the images in them.
  const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const claudeFork = (cwd: string, extra: string[] = []) => {
    const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--cwd", cwd, ...extra]);
    assert.equal(r.status, 0, r.stderr);
    const id = /--resume (\S+)/.exec(r.stdout)![1]!;
    return { id, file: join(s.env.HOME!, ".claude", "projects", realpathSync(cwd).replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`) };
  };
  const original = lines(t.path);
  const fork = claudeFork(repo);
  assert.ok(!readFileSync(fork.file, "utf8").includes("braid-blob:"));
  const asWritten = (ls: { message?: unknown; toolUseResult?: unknown }[]) => ls.map((l) => [l.message, l.toolUseResult]);
  assert.deepEqual(asWritten(lines(fork.file)), asWritten(original));

  // A fork into Codex gives its model the screenshot too.
  const codexHome = join(s.root, "codex");
  const r = braid(s.env, repo, ["fork", "5b0e2c1a", "--to", "codex"], undefined, { CODEX_HOME: codexHome });
  assert.equal(r.status, 0, r.stderr);
  const rollout = readFileSync(join(codexHome, "sessions", readdirSync(join(codexHome, "sessions"), { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"))!), "utf8");
  // ATXF's converter writes a tool's result for Codex as text, an image in it as [image].
  assert.ok(rollout.includes(`"image_url":"data:image/png;base64,${png}"`), "the screenshot, in the rollout");
  assert.ok(!rollout.includes("braid-blob:"));

  // A fork into another project: saved there, its images are kept there.
  const other = join(s.root, "other");
  mkdirSync(other);
  const away = claudeFork(other);
  braid(s.env, other, ["hook", "stop"], JSON.stringify({ session_id: away.id, transcript_path: away.file, cwd: other }));
  assert.deepEqual(readdirSync(join(other, ".braid", "blobs")).sort(), names);
  assert.equal(braid(s.env, other, ["verify", "--session", away.id]).status, 0);

  // A session braid saved before it kept blobs holds its images in its records: braid reads it as it is, keeps each
  // image in blobs as it reads, and forks it with its images.
  const inline = stored.replaceAll(`braid-blob:${sha(png)}.png`, png).replaceAll(`braid-blob:${sha(jpg)}.jpg`, jpg);
  writeFileSync(storeFile, gzip(inline));
  rmSync(blobs, { recursive: true });
  assert.match(braid(s.env, repo, ["log", ALICE]).stdout, /What is wrong in this screenshot\?/);
  assert.deepEqual(readdirSync(blobs).sort(), names);
  const back = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(back.status, 0, back.stdout);
  assert.deepEqual(asWritten(lines(claudeFork(repo, ["--new"]).file)), asWritten(original));
  // braid repack writes it again with its images in blobs, as the session's end does for it.
  const stateFile = join(repo, ".braid", "sessions", `${ALICE}.json`);
  const { packed: _packed, ...unpacked } = JSON.parse(readFileSync(stateFile, "utf8"));
  writeFileSync(stateFile, JSON.stringify(unpacked));
  const size = statSync(storeFile).size;
  const re = braid(s.env, repo, ["repack", "--all"]);
  assert.match(re.stdout, /^braid repack 5b0e2c1a\.1: \d+ KB → \d+ KB, its images in \S+\/\.braid\/blobs$/m);
  assert.ok(statSync(storeFile).size < size / 2);
  assert.ok(!gunzip(readFileSync(storeFile)).toString("utf8").includes(png.slice(0, 100)));
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).packed, true);
  assert.equal(braid(s.env, repo, ["verify", "--session", ALICE]).status, 0);
  assert.deepEqual(asWritten(lines(claudeFork(repo, ["--new"]).file)), asWritten(original));
  assert.equal(braid(s.env, repo, ["repack", "--all"]).stdout, "braid repack: every session here keeps its images in .braid/blobs\n");

  // A blob gone from the project is a problem braid verify reports.
  writeFileSync(storeFile, gzip(stored));
  rmSync(join(blobs, `${sha(jpg)}.jpg`));
  const gone = braid(s.env, repo, ["verify", "--session", ALICE]);
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /file: 1 images or other payloads its records name are not in \S+\/\.braid\/blobs, from [0-9a-f]{64}\.jpg/);
});
