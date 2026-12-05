import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agySteps, checkSteps, fromAgy } from "../src/antigravity.ts";
import { message } from "../src/protobuf.ts";
import { randomBytes } from "node:crypto";
import { adopt, keepIn, nameOnly, stash, unstash, unstashText } from "../src/blobs.ts";
import { about, ago, isPrompt, parseJsonl, printable, promptLine, slim, type Rec } from "../src/records.ts";
import { patchedFiles, turnDetail, turnsOf } from "../src/turns.ts";
import { redactString } from "../src/redact.ts";
import { projectOf, repoAt, repoFor } from "../src/repo.ts";
import { currentAgent, currentSession, recordSession } from "../src/registry.ts";
import { writePointer } from "../src/setup.ts";
import { spawnSync } from "node:child_process";
import { colors, render, type Status } from "../src/status.ts";
import { intact, readWindow, START } from "../src/transcript.ts";
import { field, protobuf, Transcript } from "./helpers.ts";


test("redaction catches credentials and leaves code alone", () => {
  const cases: [string, string][] = [
    ["key AKIAABCDEFGHIJKLMNOP here", "aws-access-key"],
    [`token ghp_${"a".repeat(36)}`, "github-token"],
    [`sk-ant-${"b".repeat(30)}`, "anthropic-key"],
    [`OPENAI_API_KEY=sk-${"c".repeat(40)}`, "openai-key"],
    ["export DB_PASSWORD=hunter2hunter2", "env-secret"],
    ['const config = { password: "correct-horse-battery" }', "quoted-secret"],
    ["postgres://admin:s3cretpass@db:5432/app", "url-password"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "private-key"],
  ];
  for (const [input, rule] of cases) {
    const counts = new Map<string, number>();
    const out = redactString(input, counts);
    assert.match(out, new RegExp(`\\[REDACTED:${rule}\\]`), input);
    assert.ok((counts.get(rule) ?? 0) >= 1, input);
  }
  for (const code of ["const token = getToken(request);", "if (password.length < 12) throw new Error()", "sendWebhook(url, body)"]) {
    const counts = new Map<string, number>();
    assert.equal(redactString(code, counts), code);
    assert.equal(counts.size, 0);
  }
  assert.equal(redactString(`${homedir()}/work/app.ts`, new Map()), "~/work/app.ts");
});

test("reading a transcript in windows gives the records of reading it whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "braid-window-"));
  const session = "5b0e2c1a-7f3d-4c2e-9a61-0d8e4b2f6c13";
  const t = new Transcript(dir, session);
  for (let i = 0; i < 12; i++) {
    t.user(`step ${i} ${"x".repeat(i * 40)}`);
    appendFileSync(t.path, JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: session }) + "\n");
    t.assistant(`done ${i}`);
    // A last prompt pointing back further than the overlap reaches.
    const first = JSON.parse(readFileSync(t.path, "utf8").split("\n")[0]!).uuid;
    if (i === 9) appendFileSync(t.path, JSON.stringify({ type: "last-prompt", lastPrompt: "step 0", leafUuid: first, sessionId: session }) + "\n");
  }
  // Claude Code writes some lines again under the uuid they have, as after a resume: one from far back, one from close by.
  const lines = readFileSync(t.path, "utf8").split("\n").filter(Boolean);
  const again = [lines[0]!, lines.at(-1)!].map((l) => ({ ...JSON.parse(l), cwd: "/work/sub" }));
  for (const l of again) appendFileSync(t.path, JSON.stringify(l) + "\n");
  const whole = readWindow(t.path, START, session)!;
  assert.equal(whole.more, false);

  // Small windows with a small overlap: records cross every boundary.
  const pieces: Rec[] = [];
  let cursor = START;
  for (let w = readWindow(t.path, cursor, session, { maxBytes: 700, overlap: 300 }); w; w = readWindow(t.path, cursor, session, { maxBytes: 700, overlap: 300 })) {
    pieces.push(...w.records.slice(w.fresh));
    cursor = w.cursor;
  }
  const shape = (rs: Rec[]) => rs.map((r) => `${r.type}:${r.id}<${r.parentId ?? ""}${r.targetId ? `>${String(r.targetId)}` : ""}`);
  assert.deepEqual(shape(pieces), shape(whole.records));
  for (const l of again) assert.equal(whole.records.filter((r) => r.id === l.uuid).length, 2, "a line written twice is two records under its uuid");
  assert.ok(whole.records.some((r) => r.id === `claude-line-36@5b0e2c1a`), "line ids count lines of the whole file");
  assert.equal(cursor.offset, statSync(t.path).size);
  assert.equal(intact(t.path, cursor), true);

  // A rewritten file no longer matches the cursor.
  const text = readFileSync(t.path, "utf8");
  const at = text.lastIndexOf("done 11");
  writeFileSync(t.path, `${text.slice(0, at)}done XI${text.slice(at + "done 11".length)}`);
  assert.equal(intact(t.path, cursor), false);
  writeFileSync(t.path, text.slice(0, 100));
  assert.equal(intact(t.path, cursor), false);
});

test("what a session is about: a name you gave, else the agent's title, else the first prompt; and the newest recap", () => {
  const meta = (title: string, kind: string): Rec => ({ type: "metadata", id: `m-${title}`, title, native: { source: "claude-code", records: [{ type: kind }] } });
  const recap = (text: string, time: string): Rec => ({
    type: "custom",
    id: `r-${time}`,
    time,
    namespace: "claude-code",
    name: "system:away_summary",
    native: { source: "claude-code", records: [{ type: "system", subtype: "away_summary", content: text }] },
  });
  const command: Rec = { type: "message", id: "u0", role: "user", content: "<command-name>/braid:init</command-name>" };
  const prompt: Rec = { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "Add retries; key AKIAABCDEFGHIJKLMNOP\nand more" }] };
  assert.deepEqual(about([command, prompt]).title, { text: "Add retries; key [REDACTED:aws-access-key]", by: "prompt" });
  const titled = about([prompt, meta("Webhook retries", "ai-title")]);
  assert.deepEqual(titled.title, { text: "Webhook retries", by: "agent" });
  const named = about([meta("retries-v2", "custom-title")], titled);
  assert.equal(about([meta("A newer title", "ai-title"), prompt], named).title?.text, "retries-v2", "a name you gave stays");
  const latest = about([recap("first", "2026-11-14T10:00:00Z"), recap("You're adding retries.\u001b[31m Next: a budget", "2026-11-14T12:00:00Z")]);
  assert.deepEqual(latest.recap, { text: "You're adding retries. Next: a budget", at: "2026-11-14T12:00:00Z" });
  assert.equal(printable("a\u001b[2Kb\u0007c\nd", 20), "ab c d", "no escapes or control characters reach the terminal");
});

test("how long ago", () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  assert.equal(ago("2026-11-14T11:59:30Z", now), "just now");
  assert.equal(ago("2026-11-14T11:55:00Z", now), "5 minutes ago");
  assert.equal(ago("2026-11-14T10:00:00Z", now), "2 hours ago");
  assert.equal(ago("2026-11-13T12:00:00Z", now), "24 hours ago");
  assert.equal(ago("2026-11-11T12:00:00Z", now), "3 days ago");
});

test("a turn starts at a prompt you typed, or a merge", () => {
  const user = (content: unknown, extra: object = {}): Rec => ({ type: "message", id: `u${Math.random()}`, role: "user", content, ...extra });
  const claude = (line: object): object => ({ native: { source: "claude-code", records: [line] } });
  assert.equal(isPrompt(user("Add retries.")), true);
  assert.equal(isPrompt(user("<command-message>braid:init</command-message>\n<command-name>/braid:init</command-name>")), true, "a command you typed");
  assert.equal(isPrompt(user([{ type: "tool_result", tool_use_id: "t", content: "ok" }])), false);
  assert.equal(isPrompt(user("Base directory for this skill", { display: false })), false);
  assert.equal(isPrompt(user("<task-notification>done</task-notification>")), false);
  assert.equal(isPrompt(user("[Request interrupted by user]")), false);
  assert.equal(isPrompt(user("<local-command-stdout>ok</local-command-stdout>")), false);
  assert.equal(isPrompt(user("Background task finished", claude({ type: "user", origin: { kind: "task-notification" } }))), false);
  assert.equal(isPrompt(user("Summary of the session", claude({ type: "user", isCompactSummary: true }))), false);
  const codex = (text: string): Rec => ({ type: "message", id: `c${Math.random()}`, role: "user", content: [{ type: "text", text }], native: { source: "codex", format: "codex-rollout", records: [{}] } });
  assert.equal(isPrompt(codex("Fix the bug.")), true);
  assert.equal(isPrompt(codex("<environment_context>\n<cwd>/w</cwd>\n</environment_context>")), false);
  assert.equal(isPrompt(codex("<skill>\n<name>tests</name>\n</skill>")), false);
  assert.equal(isPrompt({ type: "message", id: "a", role: "assistant", content: "Done." }), false);
  assert.equal(promptLine(user("<command-message>braid:fork</command-message>\n<command-name>/braid:fork</command-name>\n<command-args>.3 --to codex</command-args>")), "/braid:fork .3 --to codex");
  assert.equal(promptLine(user("Add retries.\nAnd tests.")), "Add retries. And tests.");
});

test("what a turn did: the files Claude Code's edits write and a Codex patch names, and its tool calls", () => {
  const patch = (...files: string[]) =>
    `*** Begin Patch\n${files.map((f, i) => (i % 2 ? `*** Update File: ${f}\n@@\n-a\n+b` : `*** Add File: ${f}\n+new`)).join("\n")}\n*** End Patch\n`;
  assert.deepEqual(patchedFiles("*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n*** Delete File: c.ts \n*** End Patch"), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(patchedFiles("no patch here\n*** Add File: x.ts"), []);
  const call = (block: object): Rec => ({ type: "message", id: `c${Math.random()}`, role: "assistant", content: [{ type: "tool_call", id: "x", ...block }] });
  assert.equal(turnDetail([call({ name: "apply_patch", kind: "custom", input: patch("a.ts", "b.ts", "c.ts", "d.ts") }), call({ name: "apply_patch", kind: "custom", input: patch("e.ts") })]), "5 files edited, 2 tool calls");
  assert.equal(turnDetail([call({ name: "exec_command", kind: "function", arguments: { cmd: `apply_patch <<'EOF'\n${patch("a.ts", "b.ts")}EOF` } }), call({ name: "local_shell", kind: "builtin", arguments: { command: ["apply_patch", patch("c.ts")] } })]), "3 files edited, 2 tool calls");
  const edit = (path: string) => call({ name: "Write", kind: "function", arguments: { file_path: path, content: "x" } });
  assert.equal(turnDetail([edit("a.ts"), edit("a.ts"), edit("b.ts")]), "2 files edited, 3 tool calls", "the same file twice is one file");
  assert.equal(turnDetail([call({ name: "edit_file", kind: "function", arguments: { Path: "/work/c.ts" } }), call({ name: "write_file", kind: "function", arguments: { Path: "/work/d.ts" } })]), "2 files edited, 2 tool calls", "agy edit_file and write_file");
  assert.equal(turnDetail([call({ name: "Read", kind: "function", arguments: { file_path: "a.ts" } })]), "1 tool call");
  assert.equal(turnDetail([]), "");
});

test("a project is a git repository's main checkout, or the folder itself; a session stays where it was first kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "braid-project-"));
  const git = (cwd: string, ...args: string[]) => assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0, args.join(" "));
  const main = join(dir, "main");
  mkdirSync(main);
  git(main, "init", "--quiet");
  git(main, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "--quiet", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "--quiet", join(dir, "feature"));
  mkdirSync(join(main, "sub"));
  const real = (p: string) => spawnSync("realpath", [p], { encoding: "utf8" }).stdout.trim();
  assert.equal(projectOf(join(main, "sub")), real(main));
  assert.equal(projectOf(join(dir, "feature")), real(main), "a worktree's conversations are kept in its main checkout");
  const loose = join(dir, "loose");
  mkdirSync(loose);
  assert.equal(projectOf(loose), real(loose), "outside any repository, the folder itself");
  const data = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(dir, "data");
  try {
    mkdirSync(join(main, ".braid"));
    recordSession("5b0e2c1a-0000-4000-8000-000000000000", { project: real(main) });
    assert.equal(repoFor("5b0e2c1a-0000-4000-8000-000000000000", loose).top, real(main), "a fork opened elsewhere stays with its conversation");
    assert.equal(repoFor("11111111-0000-4000-8000-000000000000", loose).top, real(loose));
  } finally {
    if (data === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = data;
  }
});

test("a session's turns, in the order of its file: each starts at a prompt you typed", () => {
  const msg = (id: string, role: string, content: unknown = "x"): Rec => ({ type: "message", id, role, content });
  const records = [{ type: "transcript", id: "h" } as Rec, msg("p1", "user", "Plan."), msg("a1", "assistant"), msg("n1", "user", "<task-notification>done</task-notification>"), msg("p2", "user", "Build."), msg("a2", "assistant")];
  assert.deepEqual(turnsOf(records).map((t) => [t.n, t.start?.id ?? null, t.records.map((r) => r.id)]), [[0, null, ["h"]], [1, "p1", ["p1", "a1", "n1"]], [2, "p2", ["p2", "a2"]]]);
});

test("the status line marks a session whose last check failed, in color, and without with NO_COLOR", () => {
  const base: Status = { session: "s", saved: true };
  assert.equal(render(base), "", "a session with nothing to say shows nothing more");
  assert.equal(render({ ...base, broken: true }), "⚠ braid verify");
  assert.equal(render({ ...base, broken: true }, colors({}).paint), "\x1b[31m⚠ braid verify\x1b[39m");
  assert.equal(render({ ...base, broken: true }, colors({ NO_COLOR: "1" }).paint), "⚠ braid verify");
});

test("an Antigravity CLI transcript as ATXF: a turn per prompt, its calls paired with the results after them, its thinking as reasoning, agy's own steps as its records", () => {
  const path = join(import.meta.dirname, "fixtures", "antigravity", "session.jsonl");
  const session = "128db661-3227-4ad2-9603-a4cae42df805";
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const whole = readWindow(path, START, session, {}, "antigravity")!;
  const at = (n: number) => whole.records[n]!;
  // A record per step, named after it, the child of the step before, keeping its line as agy wrote it.
  assert.deepEqual(whole.records.map((r) => r.id), lines.map((_, i) => `agy-${i}@128db661`));
  assert.deepEqual(whole.records.map((r) => r.parentId), [null, ...lines.slice(1).map((_, i) => `agy-${i}@128db661`)]);
  assert.deepEqual(whole.records.map((r) => JSON.stringify((r.native as { records: unknown[] }).records[0])), lines);
  // The prompt as you typed it, without what agy adds for its model.
  assert.equal(at(0).content, "List the files here, read README.md, then create notes.txt containing the word hello.");
  const blocks = (r: Rec) => (r.content as { type: string; id?: string; name?: string; text?: string }[]).map((b) => (b.type === "tool_call" ? `${b.id} ${b.name}` : b.type));
  assert.deepEqual(blocks(at(2)), ["reasoning", "agy-2-0 run_command", "agy-2-1 read_file"]);
  assert.deepEqual([at(3), at(4)].map((r) => [r.role, r.toolCallId, r.toolName]), [["tool", "agy-2-0", "run_command"], ["tool", "agy-2-1", "read_file"]]);
  assert.match(String(at(4).content), /A scratch project for studying agy sessions\./);
  assert.ok(!String(at(3).content).includes("Created At: 2026-11-27T15:14:58-08:00\nCompleted At: 2026-11-27T15:14:59-08:00\nCreated At:"), "duplicate Created At/Completed At header stripped");
  assert.deepEqual([at(2).model, at(2).usage, at(2).stop, at(19).stop], [{ provider: "google", id: "gemini-4-hydrogen-high" }, { input: 10730, output: 334, cacheRead: 0 }, "tool_use", "end"]);
  // Its errors and what it tells its model in the user's place are agy's own; a CHECKPOINT is a compaction, with its summary.
  assert.deepEqual([1, 13, 16].map((n) => `${at(n).type} ${String(at(n).name)}`), ["custom ERROR_MESSAGE", "custom SYSTEM_MESSAGE", "custom SYSTEM_MESSAGE"]);
  assert.equal(at(17).type, "compaction");
  assert.match(String(at(17).summary), /<summary>\nThe user asked for notes\.txt/);
  assert.deepEqual(
    turnsOf(whole.records).flatMap((t) => (t.start ? [`${promptLine(t.start)} (${turnDetail(t.records)}) ${t.records[0]!.id}`] : [])),
    [
      "List the files here, read README.md, then create notes.txt containing the word hello. (1 file edited, 3 tool calls) agy-0@128db661",
      "Append the word world to notes.txt on a new line, then run cat notes.txt and tell me the output. (1 file edited, 2 tool calls) agy-8@128db661",
      "/compact () agy-15@128db661",
      "What is in notes.txt? Answer from memory only. () agy-17@128db661",
    ],
    "a compaction that answers /compact starts the next turn, as one after a turn's last answer does",
  );

  // Read in windows, with an overlap that holds each batch of calls: the same records.
  const pieces: Rec[] = [];
  let cursor = START;
  for (let w = readWindow(path, cursor, session, { maxBytes: 1200, overlap: 2000 }, "antigravity"); w; w = readWindow(path, cursor, session, { maxBytes: 1200, overlap: 2000 }, "antigravity")) {
    pieces.push(...w.records.slice(w.fresh));
    cursor = w.cursor;
  }
  assert.deepEqual(pieces, whole.records);
});

test("agy's hook input, in its own words, as braid's: the conversation is the session, and a Stop with nothing left to run ends it", () => {
  const id = "bd5d712a-5a9d-4a23-a4dd-8981bfae9eb8";
  const transcriptPath = `/home/dev/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;
  const common = { artifactDirectoryPath: `/home/dev/.gemini/antigravity-cli/brain/${id}`, conversationId: id, cwd: "/home/dev/agy-probe", lastUserInput: "Run the command.", modelName: "gemini-4-hydrogen-high", transcriptPath, workspacePaths: ["/home/dev/agy-probe"] };
  const braid = { session_id: id, transcript_path: transcriptPath, cwd: "/home/dev/agy-probe", agent: "antigravity" };
  assert.deepEqual(fromAgy({ ...common, hookEventName: "PostToolUse", error: "", stepIdx: 2, toolCall: { id: "call_4521913847117534764", name: "run_command", args: {} } }), braid);
  assert.deepEqual(fromAgy({ ...common, hookEventName: "Stop", continuationActive: false, error: "", executionNum: 0, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }), { ...braid, idle: true });
  assert.deepEqual(fromAgy({ ...common, hookEventName: "Stop", fullyIdle: false }), braid);
});

test("a payload of 4 KB or more is kept once, as its bytes, and named in its place; a fork gets it back; signatures, short text and what is not base64 stay", () => {
  const repo = repoAt(mkdtempSync(join(tmpdir(), "braid-blobs-")));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(6000)]).toString("base64");
  const seal = randomBytes(9000).toString("base64");
  const rec = {
    type: "message",
    id: "m1",
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
      { type: "image_url", url: `data:image/png;base64,${png}` },
      { type: "thinking", thinking: "…", signature: seal },
      { type: "text", text: "short" },
      // Not base64 that encodes back to itself: stays.
      { type: "text", text: "A".repeat(5001) },
    ],
    native: { records: [{ toolUseResult: { file: { base64: png } } }] },
  } as Rec;
  const named = stash(rec, keepIn(repo));
  const content = named.content as { source?: { data: string }; url?: string; signature?: string; text?: string }[];
  const name = content[0]!.source!.data;
  assert.match(name, /^braid-blob:[0-9a-f]{64}\.png$/);
  assert.equal(content[1]!.url, `data:image/png;base64,${name}`, "in a data URL, after its prefix");
  assert.equal(content[2]!.signature, seal, "a signature stays with what it signs");
  assert.equal(content[4]!.text, rec.content && (rec.content as { text?: string }[])[4]!.text);
  assert.deepEqual(readdirSync(join(repo.dir, "blobs")), [name.slice("braid-blob:".length)], "the same image, kept once");
  assert.equal(readFileSync(join(repo.dir, "blobs", name.slice("braid-blob:".length))).toString("base64"), png);
  assert.equal(stash(named, keepIn(repo)), named, "named records are given back as they are");
  assert.deepEqual(stash(rec, nameOnly), named, "named alike without keeping, to compare");
  assert.deepEqual(unstash(named, [repo]), rec, "the payloads back, as they were");
  assert.equal(unstashText(`${JSON.stringify(named)}\n`, [repo]), `${JSON.stringify(rec)}\n`);
  // A name no project keeps stays as it is, as text that only reads like one.
  const stray = { text: "braid-blob:0000000000000000000000000000000000000000000000000000000000000000.png" };
  assert.deepEqual(unstash(stray, [repo]), stray);
  // Another project gets the blobs of records copied from this one.
  const other = repoAt(mkdtempSync(join(tmpdir(), "braid-blobs-")));
  adopt(other, [named], [repo]);
  assert.deepEqual(unstash(named, [other]), rec);
});

test("a lean read keeps what braid reads of each line: the same turns, prompts, title and recap as the whole lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "braid-lean-"));
  const session = "5b0e2c1a-7f3d-4c2e-9a61-0d8e4b2f6c13";
  const t = new Transcript(dir, session);
  t.user("Plan the release.");
  t.toolCall("Read", { file_path: "/work/a.ts" }, "toolu_1", "export const a = 1;");
  t.add("user", { role: "user", content: [{ type: "text", text: "Base directory for this skill: /skills/x" }] }, { isMeta: true });
  t.system("away_summary", "We planned the release.");
  t.assistant("Planned.");
  t.add("user", { role: "user", content: "<task-notification>done</task-notification>" }, { origin: { kind: "task-notification" } });
  t.user("Ship it.");
  t.assistant("Shipped.");
  t.raw({ type: "custom-title", customTitle: "Release", sessionId: session });
  const records = readWindow(t.path, START, session)!.records;
  const lean = records.map(slim);
  const shape = (rs: Rec[]) => turnsOf(rs).map((x) => [x.n, x.start?.id ?? null, x.records.length]);
  assert.deepEqual(shape(lean), shape(records));
  assert.deepEqual(lean.map(isPrompt), records.map(isPrompt));
  assert.deepEqual(about(lean), about(records));
  assert.ok(JSON.stringify(lean).length < JSON.stringify(records).length, "and smaller");
});

test("protobuf: varints past 32 bits, strings, bytes and nested messages, with fields at their defaults left out", () => {
  const ts = 1795821293;
  const m = message().int(1, 0).int(2, ts).int(3, 2 ** 40).str(4, "").str(5, "héllo").bool(6, false).bool(7, true).bytes(8, Buffer.from([0, 255])).msg(9, message().str(1, "in"));
  const fields = protobuf(m.encode());
  assert.deepEqual([...fields.keys()], [2, 3, 5, 7, 8, 9]);
  assert.deepEqual([fields.get(2), fields.get(3), fields.get(7)], [[ts], [2 ** 40], [1]]);
  assert.equal(field(m.encode(), [5]), "héllo");
  assert.deepEqual([...(fields.get(8)![0] as Buffer)], [0, 255]);
  assert.equal(field(m.encode(), [9, 1]), "in");
  assert.throws(() => message().int(1, -1), /not an integer braid writes/);
});

test("agySteps: a step per message, a response's records one step, results in the order of their calls, nothing for records no model reads", () => {
  const at = (n: number) => `2026-11-28T10:00:0${n}Z`;
  const records: Rec[] = [
    { type: "message", id: "u", parentId: null, time: at(0), role: "user", content: "Go." },
    { type: "message", id: "a1", parentId: "u", time: at(1), role: "assistant", content: [{ type: "text", text: "Both." }] },
    { type: "message", id: "a2", parentId: "a1", time: at(1), role: "assistant", content: [{ type: "tool_call", id: "c1", name: "Read", arguments: { path: "a" } }, { type: "tool_call", id: "c2", name: "Bash", arguments: { command: "ls" } }] },
    { type: "message", id: "r2", parentId: "a2", time: at(2), role: "tool", toolCallId: "c2", content: "a" },
    { type: "message", id: "r1", parentId: "r2", time: at(2), role: "tool", toolCallId: "c1", content: [{ type: "text", text: "1" }] },
    { type: "custom", id: "x", parentId: "r1", time: at(3), namespace: "claude-code", name: "attachment:file" },
    { type: "message", id: "n", parentId: "x", time: at(3), role: "user", content: "<task-notification>done</task-notification>", display: false },
    { type: "compaction", id: "k", parentId: "n", time: at(4), strategy: "summary", summary: "We read two files.", firstKeptId: null },
  ] as Rec[];
  const { steps, of } = agySteps(records);
  assert.deepEqual(steps.map((s) => s.type), [14, 15, 132, 132, 101, 23]);
  assert.deepEqual(of, [0, 1, 1, 3, 2, undefined, 4, 5]);
  assert.deepEqual([2, 3].map((i) => [field(steps[i]!.step, [5, 4, 1]), field(steps[i]!.step, [5, 4, 2]), field(steps[i]!.step, [140, 2, 1])]), [["c1", "Read", "1"], ["c2", "Bash", "a"]]);
  assert.equal(field(steps[1]!.step, [5, 1, 1]), String(Date.parse(at(1)) / 1000), "each step keeps its time, which agy tells its model");
  assert.equal(field(steps[4]!.step, [114, 1]), "<task-notification>done</task-notification>");
  assert.equal(field(steps[5]!.step, [30, 5]), "We read two files.");
  assert.equal(checkSteps(records, steps, of), undefined, "encoded steps decode back cleanly");
  assert.match(checkSteps(records, [{ ...steps[0]!, step: message().int(1, 14).int(4, 3).msg(19, message().str(2, "altered")).encode() }, ...steps.slice(1)], of) ?? "", /reads back otherwise/);
});

test("currentSession and currentAgent detect Antigravity CLI and honor empty BRAID_SESSION", () => {
  const keys = ["BRAID_SESSION", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID"] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const clear = () => { for (const k of keys) delete process.env[k]; };
  try {
    clear();
    process.env.ANTIGRAVITY_CONVERSATION_ID = "7c0a3edd-26ef-403d-ae31-4ab476d6c723";
    assert.deepEqual([currentSession(), currentAgent()], ["7c0a3edd-26ef-403d-ae31-4ab476d6c723", "antigravity"]);
    process.env.BRAID_SESSION = "";
    assert.deepEqual([currentSession(), currentAgent()], [undefined, undefined]);
  } finally {
    for (const k of keys) if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
  }
});

test("writePointer does not downgrade a newer installed CLI without force", () => {
  const dir = mkdtempSync(join(tmpdir(), "braid-ptr-"));
  const newer = join(dir, "newer", "dist", "braid.mjs");
  mkdirSync(join(dir, "newer", "dist"), { recursive: true });
  writeFileSync(join(dir, "newer", "package.json"), JSON.stringify({ version: "99.0.0" }));
  writeFileSync(newer, "");
  const cfg = join(dir, "config");
  mkdirSync(join(cfg, "braid"), { recursive: true });
  const pointer = join(cfg, "braid", "cli");
  writeFileSync(pointer, newer);
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = cfg;
  try {
    writePointer();
    assert.equal(readFileSync(pointer, "utf8"), newer, "hook leaves newer CLI alone");
    writePointer({ force: true });
    assert.notEqual(readFileSync(pointer, "utf8"), newer, "explicit init updates pointer");
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
});
