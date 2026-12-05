// The agents a session can continue in. A session is braid's own: its records,
// in ATXF, are the same whichever agent wrote them, and braid writes them out
// for any of these agents, as a new session of theirs that continues it.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { codex } from "@leostera/atxf/codex";
import { unstash, unstashText } from "./blobs.ts";
import { AGENT as AGY, agyDb, agySteps, agyTranscript, copyConversation, stepOf, writeConversation } from "./antigravity.ts";
import { asCodexShowed, braidOf, forModel, sourceOf, type Rec } from "./records.ts";
import { forkText, keptUuids, linear, ownLine, rewrite, shellWord, type ForkRecords, type Line } from "./replay.ts";
import { checkoutOf, type Repo } from "./repo.ts";
import type { Format } from "./transcript.ts";

export interface Written {
  /** The new session's id, as the agent knows it. */
  session: string;
  file: string;
  /** Lines written. */
  lines: number;
  /** The history braid's file of the new session starts with, for an agent whose own file of it holds only what it adds. */
  records?: Rec[];
}

export interface Harness {
  /** As ATXF names the agent. */
  agent: Format;
  /** As people name it. */
  title: string;
  /** The model provider this agent talks to: reasoning only its models wrote goes back to it. */
  provider: string;
  /** Writes a fork as session `session` of this agent's, in `cwd`, with paths moved by `pairs`, and the payloads its records name from `from`'s blobs. */
  write(fork: ForkRecords, all: Map<string, Rec>, cwd: string, pairs: [string, string][], session: string, from: Repo): Written;
  /** The file of session `session`, when this agent already has it where it would resume it from `cwd`. */
  existing(session: string, cwd: string): string | undefined;
  /** The command that continues a session written here, in a terminal. */
  resume(dir: string, session: string): string;
  /** The flag the command takes a first prompt with, when the agent does not take it as an argument. */
  promptFlag?: string;
}

type Attachment = { type?: string; prompt?: unknown; commandMode?: string; origin?: { kind?: string } };

/**
 * Claude Code's records as its model read them, for another agent. Claude Code
 * attaches a message typed while the agent worked to the turn: the user's own
 * is the user's message, and one from another session a note. A message in
 * the user's place that the user did not write, such as a notice that a
 * background task finished, is a note too; older versions also wrote those
 * notices as typed messages, which stay behind. What Claude Code wrote in the
 * model's place when a request failed (an expired login, say) its model never
 * read, and stays behind too.
 */
function asClaudeCodeShowed(records: Rec[]): Rec[] {
  return records.flatMap((r) => {
    const line = ownLine(r);
    if (line?.isApiErrorMessage === true) return [];
    const origin = (line?.origin as { kind?: string } | undefined)?.kind;
    if (r.type === "message" && r.role === "user" && origin && origin !== "human") return [{ ...r, display: false }];
    const a = line?.attachment as Attachment | undefined;
    if (r.type !== "custom" || a?.type !== "queued_command" || a.commandMode !== "prompt" || typeof a.prompt !== "string") return [r];
    if (a.prompt.trimStart().startsWith("<task-notification>")) return [r];
    const own = !a.origin || a.origin.kind === "human";
    return [{ type: "message", id: r.id, parentId: r.parentId, time: r.time, role: "user", content: a.prompt, ...(own ? {} : { display: false }) }];
  });
}

const responseOf = (r: Rec): string | undefined => (r.type === "message" && r.role === "assistant" && typeof r.responseId === "string" ? r.responseId : undefined);

/**
 * Each response whole before what came back while it was written: a model API
 * takes a batch of parallel calls as the calls, then their results, and Claude
 * Code writes a result that came back early between two calls of the batch.
 */
function batched(records: Rec[]): Rec[] {
  const last = new Map<string, number>();
  records.forEach((r, i) => {
    const id = responseOf(r);
    if (id) last.set(id, i);
  });
  const out: Rec[] = [];
  let held: Rec[] = [];
  let until = -1;
  records.forEach((r, i) => {
    const id = responseOf(r);
    if (id) {
      out.push(r);
      until = Math.max(until, last.get(id)!);
    } else if (i < until) held.push(r);
    else out.push(r);
    if (i >= until && held.length) {
      out.push(...held);
      held = [];
    }
  });
  return [...out, ...held];
}

/**
 * What came back after a response, its results before the notes on them, as
 * a model API takes them and Claude Code sends them: a note hangs from its
 * result, and with several results it would otherwise come between two.
 */
function resultsFirst(records: Rec[]): Rec[] {
  const isResult = (r: Rec) => r.role === "tool";
  const isNote = (r: Rec) => r.type === "custom" || (r.type === "message" && r.role === "user" && r.display === false);
  const out: Rec[] = [];
  let run: Rec[] = [];
  const flush = () => {
    out.push(...run.filter(isResult), ...run.filter((r) => !isResult(r)));
    run = [];
  };
  for (const r of records) {
    if (isResult(r) || (run.length && isNote(r))) run.push(r);
    else {
      flush();
      out.push(r);
    }
  }
  flush();
  return out;
}

/** A failed tool call's result as its text: Codex keeps a result as text, which says how the call failed. */
const asText = (r: Rec): Rec => (r.role === "tool" && r.isError ? { ...r, isError: undefined } : r);

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
/** Where Claude Code keeps session `session` of a directory, and finds it to resume it there. */
const claudeFile = (session: string, cwd: string) => join(claudeHome(), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");

/** "NAME=<dir> " when an agent keeps its sessions elsewhere than its default, so the command finds them from any terminal. */
const envFor = (name: string, fallback: string) => (dir: string | undefined): string =>
  dir && resolve(dir) !== resolve(homedir(), fallback) ? `${name}=${shellWord(dir)} ` : "";
export const claudeEnv = (): string => envFor("CLAUDE_CONFIG_DIR", ".claude")(process.env.CLAUDE_CONFIG_DIR);
export const codexEnv = (): string => envFor("CODEX_HOME", ".codex")(process.env.CODEX_HOME);
const pad = (n: number) => String(n).padStart(2, "0");

export const CLAUDE_CODE: Harness = {
  agent: "claude-code",
  title: "Claude Code",
  provider: "anthropic",
  write(fork, _all, cwd, pairs, session, from) {
    const text = forkText(fork, session, cwd, pairs);
    const file = claudeFile(session, cwd);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, unstashText(text, [from]));
    return { session, file, lines: text.split("\n").filter(Boolean).length };
  },
  existing: (session, cwd) => (existsSync(claudeFile(session, cwd)) ? claudeFile(session, cwd) : undefined),
  resume: (dir, session) => `cd ${shellWord(dir)} && ${claudeEnv()}claude --resume ${session}`,
};

/**
 * Codex keeps each session as a rollout, `sessions/YYYY/MM/DD/rollout-<local
 * time>-<id>.jsonl` under CODEX_HOME, and resumes one by its id. A rollout is
 * one line of history: the fork's context path as the model read it, with what
 * a compaction kept after its summary, as Claude Code puts it back, and each
 * batch of parallel calls before its results, and the results before the
 * notes on them. Codex adds its own instructions and environment when it
 * resumes, so those of a Codex session stay behind.
 */
/**
 * A result goes back to Codex as the output of the kind of call it answers:
 * the converter writes every result as a function call's output, and a custom
 * tool's call (apply_patch) takes a custom tool call's output.
 */
function outputsAnswerCalls(text: string): string {
  const custom = new Set<string>();
  return text
    .split("\n")
    .map((l) => {
      if (!l) return l;
      const line = JSON.parse(l) as { type?: string; payload?: { type?: string; call_id?: string } };
      const p = line.payload;
      if (line.type !== "response_item" || !p?.call_id) return l;
      if (p.type === "custom_tool_call") custom.add(p.call_id);
      if (p.type !== "function_call_output" || !custom.has(p.call_id)) return l;
      return JSON.stringify({ ...line, payload: { ...p, type: "custom_tool_call_output" } });
    })
    .join("\n");
}

/** The Codex line a record was read from, as braid keeps it. */
export function codexLineOf(r: Rec): Line | undefined {
  const n = r.native as { source?: string; records?: unknown[] } | undefined;
  const line = n?.source === "codex" && n.records?.length === 1 ? n.records[0] : undefined;
  return line && typeof line === "object" ? (line as Line) : undefined;
}

/**
 * A session_meta with the model provider Codex resumes the session with. Codex 0.169 and later refuse a session
 * that names none ("Model provider unavailable"), and keep what they first read of a session in their own
 * database; ATXF's converter names none. A session Codex wrote keeps its own.
 */
const withProvider = (line: Line): Line => ({ ...line, payload: { model_provider: CODEX.provider, ...(line.payload as Line) } });

/**
 * Records of any agent as their model read them, for `to`'s model: one line of
 * history, each response whole before its results and the results before the
 * notes on them, with reasoning only `to`'s provider wrote, a failed call's
 * result as its text, and paths moved by `pairs`.
 */
export function asModelRead(records: Rec[], to: Harness, pairs: [string, string][]): Rec[] {
  return linear(resultsFirst(batched(forModel(rewrite(asCodexShowed(asClaudeCodeShowed(records), to.agent), pairs), to.provider).map(asText))));
}

/** The ids of the tool calls in a record. */
const callsIn = (r: Rec): string[] =>
  r.type === "message" && Array.isArray(r.content) ? (r.content as { type?: string; id?: unknown }[]).flatMap((b) => (b?.type === "tool_call" && typeof b.id === "string" ? [b.id] : [])) : [];

/**
 * The context path with the rest of each response on it, from `records`, the
 * whole conversation. Claude Code writes a batch of parallel calls a block per
 * line, each result under its call, as a branch: the path to the head can
 * leave out calls of a response and their results, which the model read, and
 * which Claude Code puts back when it resumes, as it does for a response a
 * compaction kept part of. Each response goes out whole where it starts on the
 * path, with the results of its calls the path leaves out after it.
 */
function withResponses(path: Rec[], records: Rec[]): Rec[] {
  const responses = new Set(path.flatMap((r) => responseOf(r) ?? []));
  if (!responses.size) return path;
  const of = new Map<string, Rec[]>();
  const results = new Map<string, Rec>();
  for (const r of records) {
    const id = responseOf(r);
    if (id && responses.has(id)) of.set(id, [...(of.get(id) ?? []), r]);
    if (r.type === "message" && r.role === "tool" && typeof r.toolCallId === "string" && !results.has(r.toolCallId)) results.set(r.toolCallId, r);
  }
  const onPath = new Set(path.map((r) => r.id));
  const out: Rec[] = [];
  const seen = new Set<string>();
  const emit = (r: Rec) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    out.push(r);
  };
  for (const r of path) {
    const group = of.get(responseOf(r) ?? "");
    if (group && !seen.has(r.id)) {
      group.forEach(emit);
      for (const id of group.flatMap(callsIn)) {
        const result = results.get(id);
        if (result && !onPath.has(result.id)) emit(result);
      }
    }
    emit(r);
  }
  return out;
}

/**
 * The context path of a fork as the model read it: with the messages a Claude
 * Code compaction at its start kept, which Claude Code puts back after it, and
 * each response on it whole.
 */
export function withKept(fork: ForkRecords, all: Map<string, Rec>): Rec[] {
  const kept = fork.path[0] ? keptUuids(ownLine(fork.path[0])).flatMap((u) => (all.has(u) ? [all.get(u)!] : [])) : [];
  return withResponses(kept.length ? [...fork.path.slice(0, 2), ...kept, ...fork.path.slice(2)] : fork.path, [...all.values()]);
}

/** Records of other agents as Codex lines: the conversation as their model read it, converted by ATXF. The first line is a session_meta. */
function converted(records: Rec[], cwd: string, pairs: [string, string][], session: string, now: Date): Line[] {
  const prepared = asModelRead(records, CODEX, pairs);
  const header = { type: "transcript", atxf: "0.1", id: session, time: now.toISOString(), source: { agent: "braid", sessionId: session }, workspace: { cwd } };
  return codex
    .fromAtxf({ header, records: prepared } as never, { carry: false })
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);
}

/**
 * A fork as a Codex rollout of session `session`, written at `now`. Each line
 * Codex wrote goes out as it wrote it, its bookkeeping too (turn settings,
 * token counts, events, what it knew of the environment), so Codex resumes the
 * fork as it resumes the rollout itself: the lines on the context path, and
 * those it wrote after the fork's head. Records of other agents between them
 * are converted. The session_meta line is the newest session's, under the new
 * id, time and directory.
 */
export function codexText(fork: ForkRecords, all: Map<string, Rec>, cwd: string, pairs: [string, string][], session: string, now: Date): string {
  const path = withKept(fork, all);
  const onPath = new Set(path.map((r) => r.id));
  const sequence = [...path, ...fork.records.filter((r) => codexLineOf(r) && !onPath.has(r.id))];
  if (!sequence.some((r) => codexLineOf(r))) return outputsAnswerCalls(converted(path, cwd, pairs, session, now).map((l, i) => JSON.stringify(i === 0 ? withProvider(l) : l)).join("\n") + "\n");
  const out: Line[] = [];
  let meta: Line | undefined;
  let made: Line | undefined;
  let run: Rec[] = [];
  const flush = () => {
    if (!run.length) return;
    const [first, ...lines] = converted(run, cwd, pairs, session, now);
    made ??= first;
    out.push(...lines);
    run = [];
  };
  for (const r of sequence) {
    const line = codexLineOf(r);
    if (!line) run.push(r);
    else if (line.type === "session_meta") meta = line;
    else {
      flush();
      out.push(rewrite(line, pairs));
    }
  }
  flush();
  const stamp = now.toISOString();
  const payload = meta ? { ...rewrite(meta.payload as Line, pairs), id: session, ...((meta.payload as Line).session_id ? { session_id: session } : {}), timestamp: stamp, cwd } : undefined;
  const head = meta ? { ...meta, timestamp: stamp, payload } : (made ?? { timestamp: stamp, type: "session_meta", payload: { id: session, timestamp: stamp, cwd, originator: "atxf", cli_version: "0.0.0", source: "cli" } });
  return outputsAnswerCalls([withProvider(head), ...out].map((l) => JSON.stringify(l)).join("\n") + "\n");
}

export const CODEX: Harness = {
  agent: "codex",
  title: "Codex",
  provider: "openai",
  write(fork, all, cwd, pairs, session, from) {
    const now = new Date();
    const text = codexText(fork, all, cwd, pairs, session, now);
    const dir = join(codexHome(), "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    mkdirSync(dir, { recursive: true });
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const file = join(dir, `rollout-${stamp}-${session}.jsonl`);
    writeFileSync(file, unstashText(text, [from]));
    return { session, file, lines: text.split("\n").filter(Boolean).length };
  },
  existing(session) {
    // Codex finds a rollout by its id, under any day.
    const root = join(codexHome(), "sessions");
    if (!existsSync(root)) return undefined;
    const name = readdirSync(root, { recursive: true }).map(String).find((f) => f.endsWith(`-${session}.jsonl`));
    return name ? join(root, name) : undefined;
  },
  resume: (dir, session) => `cd ${shellWord(dir)} && ${codexEnv()}codex resume ${session}`,
};

/**
 * Antigravity CLI resumes a conversation from its own database of protobuf
 * steps (see antigravity.ts). A fork of a conversation agy wrote, all of one,
 * is a copy of agy's database cut at the fork's step: agy resumes it with all
 * it kept, as its models' signed reasoning and the settings of each prompt.
 * Any other fork, as of a Claude Code or Codex session, or of one that went
 * through another agent, braid writes: a step per message of the context path,
 * as the model read it, with what a Claude Code compaction kept, and paths
 * moved to the fork's directory. agy gives its model another's tool calls as
 * they were made, under their own names, and writes the fork's transcript
 * from the step after the last it was given, so braid's file of the fork
 * starts with the history agy holds, the last record named after the last
 * step.
 */
export const ANTIGRAVITY: Harness = {
  agent: AGY,
  title: "Antigravity CLI",
  provider: "google",
  write(fork, all, cwd, pairs, session, from) {
    const head = fork.path.at(-1);
    const step = head ? stepOf(head) : undefined;
    const sources = new Set(fork.path.map((r) => braidOf(r).session));
    const source = sources.size === 1 ? [...sources][0] : undefined;
    const tag = session.slice(0, 8);
    if (step !== undefined && source && fork.path.every((r) => sourceOf(r) === AGY) && existsSync(agyDb(source))) {
      const lines = copyConversation(source, session, step);
      const named = (r: Rec) => `${r.id.slice(0, r.id.lastIndexOf("@"))}@${tag}`;
      const records = fork.path.map((r, i) => ({ ...r, id: named(r), parentId: i ? named(fork.path[i - 1]!) : null }));
      return { session, file: agyTranscript(session), lines, records };
    }
    const read = asModelRead(withKept(fork, all), ANTIGRAVITY, pairs);
    // The bytes of each image go into agy's steps; braid's file keeps naming them.
    const { steps, of } = agySteps(unstash(read, [from]));
    if (!steps.length) throw new Error("this fork holds nothing Antigravity CLI's model would read: no prompt, response or result");
    const lines = writeConversation(session, steps, cwd, checkoutOf(cwd));
    // Each record is named after its step, and the records of a step before its last after their place in it.
    // In the order of agy's steps, which puts each batch's results in the order of its calls.
    const kept = read.flatMap((r, i) => (of[i] === undefined ? [] : [{ r, step: of[i]! }])).sort((a, b) => a.step - b.step);
    const total = new Map<number, number>();
    for (const k of kept) total.set(k.step, (total.get(k.step) ?? 0) + 1);
    const placed = new Map<number, number>();
    const names = kept.map(({ step }) => {
      const k = placed.get(step) ?? 0;
      placed.set(step, k + 1);
      return k + 1 < total.get(step)! ? `agy-${step}.${k}@${tag}` : `agy-${step}@${tag}`;
    });
    const records = kept.map(({ r }, i) => ({ ...r, id: names[i]!, parentId: i ? names[i - 1]! : null }));
    return { session, file: agyTranscript(session), lines, records };
  },
  existing: (session) => (existsSync(agyDb(session)) ? agyTranscript(session) : undefined),
  resume: (dir, session) => `cd ${shellWord(dir)} && agy --conversation ${session}`,
  promptFlag: "-i",
};

export const HARNESSES: Record<string, Harness> = { "claude-code": CLAUDE_CODE, claude: CLAUDE_CODE, codex: CODEX, antigravity: ANTIGRAVITY, agy: ANTIGRAVITY };

/** The agent `name` names: claude-code (or claude), codex, or antigravity (or agy). */
export function harness(name: string | undefined): Harness {
  if (name === undefined) return CLAUDE_CODE;
  const h = HARNESSES[name.toLowerCase()];
  if (!h) throw new Error(`braid writes sessions for claude-code, codex and antigravity, not ${name}`);
  return h;
}
