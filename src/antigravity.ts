// Antigravity CLI (agy), Google's terminal coding agent: where it keeps its
// conversations, how braid reads them, what its hooks give, and how braid
// writes a conversation for a fork. The harness that uses these is
// ANTIGRAVITY, in harness.ts, and braid init adds braid's hooks to agy in
// setup.ts.
//
// agy keeps each conversation twice, under ~/.gemini/antigravity-cli:
// conversations/<id>.db, a SQLite database whose steps are protobuf messages,
// which is what agy resumes from; and
// brain/<id>/.system_generated/logs/transcript_full.jsonl, one JSON line per
// step, appended as the conversation goes, which agy's hooks name as the
// transcript. braid saves the transcript, as it saves a Codex rollout. A fork
// into agy is a database: a copy of one agy wrote, cut at the fork's step, or,
// for a conversation that is not all agy's, one braid writes, a step per
// message (agySteps). Google does not document the steps; agy carries their
// definitions (gemini_coder.Step, in exa.cortex_pb), and the field numbers
// braid writes are read from them.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { jsonl, nativeOf } from "@leostera/atxf";
import type { HookInput } from "./hooks.ts";
import { decode, field, message, type Message } from "./protobuf.ts";
import { nativeLine, type Rec } from "./records.ts";
import type { OnMachine } from "./registry.ts";

export const AGENT = "antigravity";
const FORMAT = "antigravity/transcript-jsonl";

/** agy's folder. agy documents no setting that moves it, so it is the home folder's, and tests point HOME elsewhere. */
const home = () => join(homedir(), ".gemini", "antigravity-cli");
export const agyInstalled = (): boolean => existsSync(home());
/** The database agy resumes conversation `id` from. */
export const agyDb = (id: string): string => join(home(), "conversations", `${id}.db`);
/** The transcript agy writes for conversation `id`, which its hooks name. */
export const agyTranscript = (id: string): string => join(home(), "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
/** agy's hook configuration, for every workspace. */
export const agyHooksFile = (): string => join(homedir(), ".gemini", "config", "hooks.json");

/** Whether braid's hooks are in agy's hooks.json. */
export function agyHooked(): boolean {
  const file = agyHooksFile();
  if (!existsSync(file)) return false;
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isObject(config) && config.braid !== undefined;
  } catch {
    return false;
  }
}

/**
 * agy's own title for conversation `session`: from its annotation file
 * (`annotations/<id>.pbtxt`), else from its conversation index.
 */
export function agyTitle(session: string): string | undefined {
  const annotation = join(home(), "annotations", `${session}.pbtxt`);
  if (existsSync(annotation)) {
    try {
      const m = /(?:^|\n)title\s*:\s*("(?:[^"\\]|\\.)*")/.exec(readFileSync(annotation, "utf8"));
      const text = m ? (JSON.parse(m[1]!) as string).trim() : "";
      if (text) return text;
    } catch {
      // fall through to the index
    }
  }
  const index = join(home(), "conversation_summaries.db");
  if (!existsSync(index)) return undefined;
  try {
    const db = new (sqlite().DatabaseSync)(index, { readOnly: true });
    try {
      const row = db.prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?").get(session) as { title?: unknown } | undefined;
      return typeof row?.title === "string" && row.title.trim() ? row.title.trim() : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

type Step = Record<string, unknown>;
const isObject = (v: unknown): v is Step => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);

/** The prompt you typed: agy gives it to its model inside <USER_REQUEST>, after which it adds its own notes, as the time and settings you changed. */
const request = (content: string): string => /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content)?.[1] ?? content;

/** The step of agy's a record was read from. */
export const stepOf = (r: Rec): number | undefined => {
  const n = nativeLine(r)?.step_index;
  return typeof n === "number" ? n : undefined;
};

/**
 * The records of an agy transcript's lines, `base` lines into the file: one
 * per step, named after the step and the session (`agy-<step>@<session>`),
 * each the child of the step before it, each keeping its line. A prompt is a
 * user message holding the request alone. A model response is an assistant
 * message: its thinking as reasoning, its text, its tool calls; the GENERIC
 * steps after it are the calls' results, in the order of the calls. The
 * transcript names no call ids, so each call is named after its step and its
 * place in it (`agy-<step>-<n>`). A compaction (CHECKPOINT) keeps its summary.
 * What agy tells its model in the user's place (SYSTEM_MESSAGE), its errors
 * and steps braid does not know are agy's own records, which no other agent's
 * model is given.
 */
export function agyRecords(text: string, base: number, session: string): Rec[] {
  const tag = session.slice(0, 8);
  const out: Rec[] = [];
  let calls: { id: string; name: string }[] = [];
  jsonl.parse(text).forEach((unit, i) => {
    const step = isObject(unit.value) ? unit.value : {};
    const n = count(step.step_index);
    const id = n === undefined ? `agy-line-${base + i + 1}@${tag}` : `agy-${n}@${tag}`;
    // The first step read, past the conversation's first, hangs from the step before it: read by an earlier save, or
    // in the history a fork's file starts with.
    const parentId = out.at(-1)?.id ?? (n ? `agy-${n - 1}@${tag}` : null);
    const time = typeof step.created_at === "string" ? step.created_at : (out.at(-1)?.time ?? new Date(0).toISOString());
    const node = { id, parentId, time, native: nativeOf([unit], AGENT, FORMAT) };
    const content = typeof step.content === "string" ? step.content : "";
    if (step.type === "USER_INPUT") {
      calls = [];
      out.push({ type: "message", ...node, role: "user", content: request(content) });
    } else if (step.type === "PLANNER_RESPONSE") {
      const tools = Array.isArray(step.tool_calls) ? step.tool_calls.filter(isObject) : [];
      calls = tools.map((c, k) => ({ id: `agy-${n ?? base + i + 1}-${k}`, name: String(c.name ?? "") }));
      const thinking = typeof step.thinking === "string" && step.thinking.trim() ? step.thinking : undefined;
      const [input, output, cacheRead] = [count(step.input_tokens), count(step.output_tokens), count(step.cache_read_tokens)];
      out.push({
        type: "message",
        ...node,
        role: "assistant",
        content: [
          ...(thinking ? [{ type: "reasoning", text: thinking }] : []),
          ...(content ? [{ type: "text", text: content }] : []),
          ...calls.map((c, k) => ({ type: "tool_call", id: c.id, name: c.name, kind: "function", arguments: isObject(tools[k]!.args) ? tools[k]!.args : {} })),
        ],
        ...(typeof step.model === "string" ? { model: { provider: "google", id: step.model } } : {}),
        ...(input !== undefined && output !== undefined ? { usage: { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}) } } : {}),
        stop: calls.length ? "tool_use" : "end",
      });
    } else if (step.type === "GENERIC" && calls.length) {
      // ponytail: results pair with calls by position within one read, so a batch whose results run past the overlap
      // (2 MB) before a save's cursor reads its later results as agy's own steps. Upgrade: each call's id from agy's db.
      const call = calls.shift()!;
      const error = typeof step.error === "string" && step.error ? step.error : undefined;
      // agy's transcript logger prepends Created At/Completed At on top of tool output that already starts with it.
      const output = (content || (error ?? "")).replace(/^(Created At: [^\n]+\nCompleted At: [^\n]+\n)\1/, "$1");
      out.push({ type: "message", ...node, role: "tool", toolCallId: call.id, toolName: call.name, content: output, ...(error ? { isError: true } : {}) });
    } else if (step.type === "CHECKPOINT") {
      out.push({ type: "compaction", ...node, strategy: "summary", summary: content, firstKeptId: null });
    } else out.push({ type: "custom", ...node, namespace: AGENT, name: typeof step.type === "string" ? step.type : "unparsed" });
  });
  return out;
}

/**
 * What agy gives a hook on stdin, in its own words (camelCase), as braid's:
 * the conversation is the session. agy has no SessionEnd hook; its Stop says
 * when nothing is left to run (fullyIdle), which braid takes as one.
 */
export function fromAgy(input: Record<string, unknown>): HookInput {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return { session_id: str(input.conversationId), transcript_path: str(input.transcriptPath), cwd: str(input.cwd), agent: AGENT, ...(input.fullyIdle === true ? { idle: true } : {}) };
}

/** node:sqlite, which Node has had since 22.13: loaded when needed, so braid runs where it is missing, as in bun. */
function sqlite(): typeof import("node:sqlite") {
  const m = process.getBuiltinModule?.("node:sqlite");
  if (!m) throw new Error("braid reads Antigravity CLI's conversations, which agy keeps in SQLite, with Node 22.13 or later");
  return m;
}

/**
 * Every agy conversation on this machine whose transcript is there, with the
 * folder it ran in: agy's index of its conversations names each one's
 * workspace. Without node:sqlite, none.
 */
export function agySessions(): OnMachine[] {
  const index = join(home(), "conversation_summaries.db");
  if (!existsSync(index)) return [];
  let rows: { id: unknown; uris: unknown }[];
  try {
    const db = new (sqlite().DatabaseSync)(index, { readOnly: true });
    try {
      const cols = new Set((db.prepare("PRAGMA table_info(conversation_summaries)").all() as { name?: string }[]).map((c) => c.name));
      const where = cols.has("parent_conversation_id") ? " WHERE parent_conversation_id = ''" : "";
      rows = db.prepare(`SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries${where}`).all() as typeof rows;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  return rows.flatMap(({ id, uris }) => {
    try {
      const session = String(id);
      const transcript = agyTranscript(session);
      const cwd = fileURLToPath(String((JSON.parse(String(uris)) as unknown[])[0]));
      return existsSync(transcript) ? [{ session, transcript, agent: AGENT, cwd }] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Copies agy's conversation `source` as `target`, up to and including step
 * `step`, and returns how many steps the copy holds. The database is read as
 * one consistent snapshot, with what agy has not yet checkpointed from its
 * write-ahead log (VACUUM INTO), and written under a temporary name, so agy
 * never sees half a copy. The copy keeps the steps up to `step`, and takes the
 * new id where agy looks a conversation up (trajectory_meta.cascade_id); agy
 * resumes such a copy with the conversation's memory. gen_metadata and
 * executor_metadata, a row per model call and per turn, are numbered on their
 * own, not by step, and are kept whole: agy numbers the rows it adds after the
 * last, as it did in a whole copy it resumed.
 */
export function copyConversation(source: string, target: string, step: number): number {
  const { DatabaseSync } = sqlite();
  const from = agyDb(source);
  if (!existsSync(from)) throw new Error(`Antigravity CLI no longer has conversation ${source.slice(0, 8)}: ${from} is gone`);
  const to = agyDb(target);
  const tmp = `${to}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const src = new DatabaseSync(from, { readOnly: true });
  try {
    src.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  } finally {
    src.close();
  }
  // Private, as agy keeps its own.
  chmodSync(tmp, 0o600);
  const db = new DatabaseSync(tmp);
  let kept: number;
  try {
    db.prepare("DELETE FROM steps WHERE idx > ?").run(step);
    db.prepare("UPDATE trajectory_meta SET cascade_id = ?").run(target);
    kept = Number((db.prepare("SELECT count(*) AS n FROM steps").get() as { n: number }).n);
  } finally {
    db.close();
  }
  renameSync(tmp, to);
  return kept;
}

/**
 * The tables of an agy conversation database, as agy makes them. agy reads a
 * conversation only from a database whose user_version is 1; one at 0 resumes
 * as a conversation with no history.
 */
const SCHEMA = [
  "CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))",
  "CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
  "CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
  "CREATE TABLE `executor_metadata` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
  "CREATE TABLE `parent_references` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
  'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))',
  "CREATE TABLE `battle_mode_infos` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
  "CREATE INDEX `idx_steps_status` ON `steps`(`status`)",
  "CREATE INDEX `idx_steps_step_type` ON `steps`(`step_type`)",
];

/** agy's step types (exa.cortex_pb.CortexStepType), each with the field of gemini_coder.Step that holds its message. */
const KIND = {
  USER_INPUT: { type: 14, field: 19 },
  PLANNER_RESPONSE: { type: 15, field: 20 },
  CHECKPOINT: { type: 23, field: 30 },
  SYSTEM_MESSAGE: { type: 101, field: 114 },
  GENERIC: { type: 132, field: 140 },
} as const;
/** CortexStepStatus DONE, and who wrote a step (CortexStepSource). */
const DONE = 3;
const SOURCE = { MODEL: 2, USER_EXPLICIT: 4, SYSTEM: 5 } as const;
/** trajectory_meta of a conversation the CLI runs: CortexTrajectoryType CASCADE, CortexTrajectorySource CLI. */
const CASCADE = 4;
const CLI = 17;

/** One step braid writes: its type, its CortexStepMetadata, and the whole gemini_coder.Step. */
export interface AgyStep {
  type: number;
  metadata: Buffer;
  step: Buffer;
}

type Block = { type?: string; text?: string; mediaType?: string; data?: string; id?: string; name?: string; arguments?: unknown };
const blocks = (content: unknown): Block[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content.filter(isObject) as Block[]) : []);
const textIn = (content: unknown, sep = "\n"): string =>
  blocks(content)
    .flatMap((b) => ((b.type === "text" || b.type === "resource") && b.text ? [b.text] : []))
    .join(sep);
const imagesIn = (content: unknown): Block[] => blocks(content).filter((b) => b.type === "image" && typeof b.data === "string" && !b.data.startsWith("braid-blob:"));

/** google.protobuf.Timestamp of an ISO time. */
function timestamp(iso: string | undefined): Message {
  const ms = Date.parse(iso ?? "");
  const t = Number.isFinite(ms) ? ms : Date.now();
  return message()
    .int(1, Math.floor(t / 1000))
    .int(2, (t % 1000) * 1e6);
}

/** An image as exa.codeium_common_pb.Media: its type and its bytes, which agy gives its model inline. */
const media = (image: Block): Message => message().str(1, image.mediaType).bytes(2, Buffer.from(image.data!, "base64"));

/** exa.codeium_common_pb.ChatToolCall: its id, name and arguments as JSON. */
const toolCall = (c: { id: string; name: string; args: string }): Message => message().str(1, c.id).str(2, c.name).str(3, c.args);

/**
 * agy's steps for records of any agent, as the model read them (see
 * forModel): what agy needs to resume a conversation, which it rebuilds its
 * model's request from. A prompt is a USER_INPUT, with its images; a note in
 * the user's place a SYSTEM_MESSAGE, as agy writes its own; a response (the
 * assistant messages in a row) one PLANNER_RESPONSE with its text, its
 * reasoning and its tool calls; each result a GENERIC step naming the call it
 * answers; a compaction's summary a CHECKPOINT, and what one replaced its
 * messages. agy adds its own instructions, tools and notes when it resumes,
 * and gives its model reasoning of no one's, so a response's reasoning is
 * there for agy to show. Records of nothing a model reads (settings, an
 * agent's own records) make no step. `of[i]` is the step record i went into,
 * if any.
 */
export function agySteps(given: Rec[]): { steps: AgyStep[]; of: (number | undefined)[] } {
  // Each batch of results in the order of its calls: agy pairs them in order, and leaves out a call whose result
  // comes after a later call's, as another agent may have written them in the order they came back.
  const isResult = (r: Rec | undefined) => r?.type === "message" && r.role === "tool";
  const order = new Map<string, number>();
  const rank = (r: Rec) => order.get(String(r.toolCallId)) ?? Number.MAX_SAFE_INTEGER;
  const at = given.map((_, i) => i);
  for (let i = 0; i < at.length; i++) {
    const r = given[i]!;
    if (r.type === "message" && r.role === "assistant") for (const b of blocks(r.content)) if (b.type === "tool_call" && b.id) order.set(b.id, order.size);
    if (!isResult(r)) continue;
    let j = i;
    while (isResult(given[j + 1])) j++;
    at.splice(i, j - i + 1, ...at.slice(i, j + 1).sort((a, b) => rank(given[a]!) - rank(given[b]!)));
    i = j;
  }
  const records = at.map((i) => given[i]!);
  const steps: AgyStep[] = [];
  const of: (number | undefined)[] = given.map(() => undefined);
  const calls = new Map<string, { name: string; args: string }>();
  const add = (kind: (typeof KIND)[keyof typeof KIND], source: number, time: string | undefined, body: Message, call?: { id: string; name: string; args: string }) => {
    const metadata = message()
      .msg(1, timestamp(time))
      .int(3, source)
      .msg(4, call && toolCall(call))
      .encode();
    const step = message().int(1, kind.type).int(4, DONE).bytes(5, metadata).msg(kind.field, body).encode();
    steps.push({ type: kind.type, metadata, step });
    return steps.length - 1;
  };
  const prompt = (text: string, images: Block[], time: string | undefined) => {
    if (!text && !images.length) return undefined;
    const input = message().str(2, text);
    if (text) input.msg(3, message().str(1, text));
    for (const image of images) input.msg(9, media(image));
    return add(KIND.USER_INPUT, SOURCE.USER_EXPLICIT, time, input);
  };
  const note = (text: string, time: string | undefined) => (text ? add(KIND.SYSTEM_MESSAGE, SOURCE.SYSTEM, time, message().str(1, text)) : undefined);
  const response = (group: Rec[]) => {
    const content = group.flatMap((r) => blocks(r.content));
    const text = content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n\n");
    const thinking = content.flatMap((b) => (b.type === "reasoning" && b.text ? [b.text] : [])).join("\n\n");
    const planner = message().str(1, text).str(3, thinking).str(6, String(group[0]!.responseId ?? group[0]!.id));
    let called = false;
    for (const b of content) {
      if (b.type !== "tool_call" || !b.id) continue;
      const call = { id: b.id, name: String(b.name ?? ""), args: JSON.stringify(isObject(b.arguments) ? b.arguments : (b.arguments ?? {})) };
      calls.set(call.id, call);
      planner.msg(7, toolCall(call));
      called = true;
    }
    return text || thinking || called ? add(KIND.PLANNER_RESPONSE, SOURCE.MODEL, group.at(-1)!.time, planner) : undefined;
  };
  const result = (r: Rec) => {
    const id = String(r.toolCallId ?? "");
    const call = calls.get(id) ?? { name: String(r.toolName ?? ""), args: "{}" };
    // exa.cortex_pb.GenericStepResult: its text, and its images as exa.codeium_common_pb.Media.
    const out = message().str(1, textIn(r.content));
    for (const image of imagesIn(r.content)) out.msg(4, media(image));
    return add(KIND.GENERIC, SOURCE.MODEL, r.time, message().msg(2, out), { id, ...call });
  };
  /** The messages a compaction kept in place of what came before it, as Codex's are. */
  const replaced = (r: Rec) => {
    let last: number | undefined;
    for (const b of (r.replacement as { role?: string; content?: unknown; display?: boolean }[]).filter(isObject)) {
      const body = { ...b, type: "message", id: r.id, time: r.time } as Rec;
      last =
        (b.role === "assistant" ? response([body]) : b.role === "user" ? (b.display === false ? note(textIn(b.content), r.time) : prompt(textIn(b.content), imagesIn(b.content), r.time)) : undefined) ??
        last;
    }
    return last;
  };
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.type === "message" && r.role === "assistant") {
      let j = i;
      while (records[j + 1]?.type === "message" && records[j + 1]!.role === "assistant") j++;
      const step = response(records.slice(i, j + 1));
      for (let k = i; k <= j; k++) of[at[k]!] = step;
      i = j;
    } else if (r.type === "message" && r.role === "user") of[at[i]!] = r.display === false ? note(textIn(r.content), r.time) : prompt(textIn(r.content), imagesIn(r.content), r.time);
    else if (r.type === "message" && r.role === "tool") of[at[i]!] = result(r);
    else if (r.type === "compaction" && Array.isArray(r.replacement)) of[at[i]!] = replaced(r);
    else if (r.type === "compaction" && typeof r.summary === "string" && r.summary)
      // exa.cortex_pb.CortexStepCheckpoint: the summary agy gives its model in place of what came before, shown as the latest.
      of[at[i]!] = add(KIND.CHECKPOINT, SOURCE.SYSTEM, r.time, message().str(5, r.summary).int(12, steps.length).bool(24, true));
  }
  return { steps, of };
}

/**
 * Writes `steps` as agy's conversation `session`, run in `cwd` (in the git
 * checkout `root`, if any), and returns how many steps it holds. The database
 * is written under a temporary name, so agy never sees half of one, and is
 * private, as agy keeps its own. agy needs the steps alone to resume it: the
 * rows it keeps per model call and per turn, and its index of conversations,
 * it adds to as the conversation goes on.
 */
export function writeConversation(session: string, steps: AgyStep[], cwd: string, root?: string): number {
  const { DatabaseSync } = sqlite();
  const to = agyDb(session);
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  // exa.cortex_pb.CortexTrajectoryMetadata: the workspace (CortexWorkspaceMetadata), when it began, the conversation it is.
  const uri = pathToFileURL(cwd).href;
  const workspace = message()
    .str(1, uri)
    .str(2, root && pathToFileURL(root).href);
  const meta = message()
    .msg(1, workspace)
    .msg(2, timestamp(undefined))
    .str(6, session)
    .str(7, uri)
    .encode();
  const db = new DatabaseSync(tmp);
  try {
    db.exec("PRAGMA page_size = 32768");
    for (const sql of SCHEMA) db.exec(sql);
    db.exec("PRAGMA user_version = 1");
    db.exec("BEGIN");
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)").run(randomUUID(), session, CASCADE, CLI);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(meta);
    const insert = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");
    steps.forEach((s, i) => insert.run(i, s.type, DONE, s.metadata, s.step));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, to);
  return steps.length;
}

/**
 * Checks that agy's own database for `session`, when it is still on this
 * machine, is one agy resumes: user_version 1, and its trajectory_meta names
 * `session`. Undefined when the database is gone or node:sqlite is missing.
 */
export function checkConversation(session: string): { steps: number; problem?: string } | undefined {
  const file = agyDb(session);
  if (!existsSync(file)) return undefined;
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
  try {
    ({ DatabaseSync } = sqlite());
  } catch {
    return undefined;
  }
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
      if (version !== 1) return { steps: 0, problem: `agy's database has user_version ${version}, which agy resumes with no history` };
      const meta = db.prepare("SELECT cascade_id FROM trajectory_meta WHERE cascade_id = ?").get(session);
      if (!meta) return { steps: 0, problem: "agy's database does not name this conversation in trajectory_meta" };
      const steps = Number((db.prepare("SELECT count(*) AS n FROM steps").get() as { n?: unknown } | undefined)?.n ?? 0);
      return { steps };
    } finally {
      db.close();
    }
  } catch (err) {
    return { steps: 0, problem: `agy's database does not open: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Checks that every record `agySteps` encoded for a fork decodes back from its
 * protobuf step with the same prompt, response, tool calls, results or
 * compaction summary. Returns the first problem found, if any.
 */
export function checkSteps(records: Rec[], steps: AgyStep[], of: (number | undefined)[]): string | undefined {
  const decoded = steps.map((s) => decode(s.step));
  for (let i = 0; i < steps.length; i++) {
    const d = decoded[i]!;
    if (d.get(1)?.[0] !== steps[i]!.type || d.get(4)?.[0] !== DONE) return `step ${i} does not decode with its type and status`;
  }
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const at = of[i];
    if (r.type === "message" && r.role === "user") {
      const text = textIn(r.content);
      if (!text) continue;
      if (at === undefined) return `prompt record ${r.id} was left out of the fork`;
      const path = r.display === false ? [KIND.SYSTEM_MESSAGE.field, 1] : [KIND.USER_INPUT.field, 2];
      if (field(steps[at]!.step, path) !== text) return `prompt record ${r.id} reads back otherwise from step ${at}`;
    } else if (r.type === "message" && r.role === "assistant") {
      const content = blocks(r.content);
      const texts = content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : []));
      const calls = content.filter((b) => b.type === "tool_call" && b.id);
      if (!texts.length && !calls.length) continue;
      if (at === undefined) return `response record ${r.id} was left out of the fork`;
      const body = decoded[at]!.get(KIND.PLANNER_RESPONSE.field)?.[0];
      if (!(body instanceof Buffer)) return `step ${at} holds no response body`;
      const gotText = field(steps[at]!.step, [KIND.PLANNER_RESPONSE.field, 1]) ?? "";
      for (const t of texts) if (!gotText.includes(t)) return `response record ${r.id} reads back otherwise from step ${at}`;
      const gotCalls = new Set((decode(body).get(7) ?? []).map((c) => (c instanceof Buffer ? `${field(c, [1])}:${field(c, [2])}` : "")));
      for (const c of calls) if (!gotCalls.has(`${c.id}:${String(c.name ?? "")}`)) return `tool call ${c.id} was lost from step ${at}`;
    } else if (r.type === "message" && r.role === "tool") {
      if (at === undefined) return `tool result ${r.id} was left out of the fork`;
      const id = String(r.toolCallId ?? "");
      const text = textIn(r.content);
      if ((field(steps[at]!.step, [5, 4, 1]) ?? "") !== id || (field(steps[at]!.step, [KIND.GENERIC.field, 2, 1]) ?? "") !== text)
        return `tool result ${r.id} reads back otherwise from step ${at}`;
    } else if (r.type === "compaction" && typeof r.summary === "string" && r.summary) {
      if (at === undefined) return `compaction ${r.id} was left out of the fork`;
      if (field(steps[at]!.step, [KIND.CHECKPOINT.field, 5]) !== r.summary) return `compaction ${r.id} reads back otherwise from step ${at}`;
    }
  }
  return undefined;
}
