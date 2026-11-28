// Agents. An agent is a session braid writes from the project's
// conversations: who it is and what it knows, as the turns of a conversation,
// under a name. Each fork of it is a fresh copy, which starts with its kickoff.
// Its turns are its versions: `accountant.12` is the agent as it stood after
// its twelfth, and building it again adds turns after the last. braid calls no
// model of its own: the agent you run reads the conversations with
// `braid export` and writes the turns, and `braid create` writes them down.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { allSessions, resolve } from "./load.ts";
import { isCodexContext, isTurn, type Rec } from "./records.ts";
import { redactString } from "./redact.ts";
import { recordSession } from "./registry.ts";
import type { Repo } from "./repo.ts";
import { writeRecords } from "./save.ts";
import { loadState, newState, saveState, withLock, type SessionState } from "./state.ts";
import { firstRecord, readRecords } from "./store.ts";
import { TURN, turnAt, turnsOf } from "./turns.ts";

/** What `braid create` takes: the agent's turns, written or copied from a session, and what it does when it starts. */
export interface Spec {
  /** One line on who the agent is, for braid agents. */
  about?: string;
  turns: ({ user: string; assistant: string } | { copy: string })[];
  /** The first prompt of each start of the agent, unless the fork names another. */
  kickoff?: string;
  /** The sessions, or turns, the agent was built from. */
  sources?: string[];
}

/** The project's agents, with their state. */
export function agents(repo: Repo): { session: string; state: SessionState }[] {
  return allSessions(repo).flatMap(({ session }) => {
    const state = loadState(repo, session);
    return state?.brain && state.chunks > 0 ? [{ session, state }] : [];
  });
}

/** How braid names a session's turns: an agent by its name, any other session by its id's first characters. */
export function prefixOf(repo: Repo, session: string): string {
  const state = loadState(repo, session);
  return state?.brain && state.title ? state.title.text : session.slice(0, 8);
}

/** A name an agent can take: letters, digits, - and _, and one braid cannot read as a session id. */
function checkName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || /^[0-9a-f-]+$/.test(name))
    throw new Error(`${name} cannot name an agent: use letters, digits, - and _, with a letter after f (as in accountant), so it reads as no session id`);
}

function readSpec(path: string): Spec {
  const spec = JSON.parse(readFileSync(path, "utf8")) as Spec;
  const ok = (t: unknown) => {
    const x = t as Record<string, unknown>;
    return !!x && (typeof x.copy === "string" || (typeof x.user === "string" && typeof x.assistant === "string"));
  };
  if (!Array.isArray(spec?.turns) || spec.turns.length === 0 || !spec.turns.every(ok))
    throw new Error(`${path}: turns must list the agent's turns, each {"user": "...", "assistant": "..."} or {"copy": "<session>.<n>"}`);
  return spec;
}

/**
 * The messages of a turn, as a model reads them, for an agent: no native
 * lines, no reasoning, which only the provider that wrote it reads back, and
 * none of the notes an agent writes in the user's place.
 */
function copied(records: Rec[]): Rec[] {
  return records.flatMap((r): Rec[] => {
    if (r.type !== "message" || r.display === false || isCodexContext(r)) return [];
    const { native: _native, ext: _ext, ...rest } = r;
    const content = Array.isArray(r.content) ? (r.content as { type?: string }[]).filter((b) => b?.type !== "reasoning") : r.content;
    if (Array.isArray(content) && content.length === 0) return [];
    return [{ ...rest, content }];
  });
}

export type Where = (target: string) => { repo: Repo; session: string };

/**
 * Writes agent `name` in `repo` from the spec at `path`: a new session, or,
 * for an agent of that name, its next turns. `where` finds a session a turn
 * is copied from.
 */
export function create(repo: Repo, name: string, path: string, where: Where): { session: string; state: SessionState; added: number; fresh: boolean; before: number } {
  checkName(name);
  const spec = readSpec(path);
  const found = resolve(repo, name);
  if (found.length > 1) throw new Error(`${name} names ${found.length} sessions; braid sessions lists them`);
  const prior = found[0] ? loadState(repo, found[0].session) : undefined;
  if (found[0] && !prior?.brain) throw new Error(`${name} names a session that is no agent; give the agent another name`);
  const session = found[0]?.session ?? randomUUID();
  const now = new Date().toISOString();
  const sources = new Set(prior?.brain?.sources ?? []);
  for (const s of spec.sources ?? []) sources.add(s);

  const records: Rec[] = [];
  // The projects of the sessions turns are copied from, whose blobs their records name.
  const from: Repo[] = [];
  const say = (role: "user" | "assistant", text: string) =>
    records.push({ type: "message", id: randomUUID(), time: now, role, content: role === "user" ? text : [{ type: "text", text }] });
  for (const t of spec.turns) {
    if ("copy" in t) {
      const m = TURN.exec(t.copy);
      if (!m) throw new Error(`${t.copy}: name a turn to copy as <session>.<n>; braid log lists a session's turns`);
      const at = where(m[1]!);
      const turn = turnAt(at.repo, at.session, Number(m[2]));
      if (!turn) throw new Error(`${t.copy}: no such turn; braid log lists a session's turns`);
      for (const r of copied(turn.turn.records)) records.push({ ...r, id: randomUUID() });
      from.push(turn.repo);
      sources.add(`${prefixOf(turn.repo, turn.session)}.${turn.turn.n}`);
    } else {
      say("user", t.user);
      say("assistant", t.assistant);
    }
  }

  return withLock(repo, `save-${session}`, () => {
    const state = loadState(repo, session) ?? { ...newState(session), turn: 0 };
    let parent = state.head ?? null;
    const linked = records.map((r) => {
      const out = { ...r, parentId: parent };
      parent = r.id;
      return out;
    });
    state.title = { text: name, by: "user" };
    state.brain = {
      ...(spec.about ?? prior?.brain?.about ? { about: spec.about ?? prior?.brain?.about } : {}),
      ...(spec.kickoff ?? prior?.brain?.kickoff ? { kickoff: spec.kickoff ?? prior?.brain?.kickoff } : {}),
      sources: [...sources],
      at: now,
    };
    const added = writeRecords(repo, state, linked, { time: now, title: name }, from);
    saveState(repo, state);
    recordSession(session, { project: repo.top });
    return { session, state, added, fresh: !prior, before: prior?.turn ?? 0 };
  });
}

const text = (c: unknown): string =>
  typeof c === "string"
    ? c
    : Array.isArray(c)
      ? c.map((b) => (typeof b === "string" ? b : b?.type === "text" && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n")
      : "";
const clip = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** A record as an agent reads it in an export: messages whole, tool calls and their results in short. */
function lines(r: Rec): string[] {
  if (r.type === "compaction") return [`summary: ${String(r.summary ?? "")}`];
  if (r.type !== "message" || !isTurn(r) || r.display === false) return [];
  if (r.role === "tool") return [`← ${clip(text(r.content), 400)}`];
  const out: string[] = [];
  const said = text(r.content).trim();
  if (said) out.push(`${r.role}: ${said}`);
  for (const b of Array.isArray(r.content) ? (r.content as { type?: string; name?: string; arguments?: unknown }[]) : [])
    if (b?.type === "tool_call") out.push(`→ ${String(b.name)} ${clip(JSON.stringify(b.arguments ?? {}), 300)}`);
  return out;
}

/**
 * A session as text for an agent to read: each turn under its name, the
 * messages whole, tool calls and their results in short, credentials hidden.
 * `after`: only the turns after that one.
 */
export function exportText(repo: Repo, session: string, after = 0): string {
  const state = loadState(repo, session);
  const prefix = prefixOf(repo, session);
  const records = readRecords(repo, session, { lean: true });
  const day = (iso: unknown) => (typeof iso === "string" ? iso.slice(0, 16).replace("T", " ") : "");
  const head = `# ${prefix}${state?.title && !state.brain ? ` · ${state.title.text}` : ""} · ${state?.brain ? "agent" : state?.harness ?? "session"} · ${day(records[0]?.time)}`;
  const out = [head];
  for (const t of turnsOf(records, state?.turnsBefore)) {
    if (t.n <= after) continue;
    const body = t.records.flatMap(lines);
    if (!body.length) continue;
    out.push("", `## ${prefix}.${t.n}${t.start ? ` · ${day(t.start.time)}` : ", before its first prompt"}`, ...body);
  }
  return redactString(`${out.join("\n")}\n`, new Map());
}

/** The project's conversations, oldest first, for `braid export --all`: every saved session but its agents. */
export function conversations(repo: Repo): string[] {
  return allSessions(repo)
    .flatMap(({ session }) => {
      const state = loadState(repo, session);
      if (!state || state.chunks === 0 || state.brain) return [];
      const first = firstRecord(repo, session)?.time;
      return [{ session, first: typeof first === "string" ? first : "" }];
    })
    .sort((a, b) => a.first.localeCompare(b.first))
    .map((s) => s.session);
}
