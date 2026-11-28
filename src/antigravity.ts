// Antigravity CLI (agy), Google's terminal coding agent: where it keeps its
// conversations, how braid reads them, what its hooks give, and how braid
// copies a conversation for a fork. The harness that uses these is ANTIGRAVITY,
// in harness.ts, and braid init adds braid's hooks to agy in setup.ts.
//
// agy keeps each conversation twice, under ~/.gemini/antigravity-cli:
// conversations/<id>.db, a SQLite database whose steps are protobuf messages
// Google does not document, which is what agy resumes from; and
// brain/<id>/.system_generated/logs/transcript_full.jsonl, one JSON line per
// step, appended as the conversation goes, which agy's hooks name as the
// transcript. braid saves the transcript, as it saves a Codex rollout. It does
// not write agy's steps: a fork into agy is a copy of a conversation agy wrote,
// cut at the fork's step. Writing steps, which would let any session fork into
// agy, means encoding agy's protobuf messages.
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonl, nativeOf } from "@leostera/atxf";
import type { HookInput } from "./hooks.ts";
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
      out.push({ type: "message", ...node, role: "tool", toolCallId: call.id, toolName: call.name, content: content || (error ?? ""), ...(error ? { isError: true } : {}) });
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
      rows = db.prepare("SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries").all() as typeof rows;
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
