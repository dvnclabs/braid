// A session's records, appended as the session goes: .braid/sessions/<id>.jsonl.gz,
// one ATXF record per line, in the order saved, gzip-compressed. Each save
// appends one gzip member, so nothing written is ever rewritten, and any gzip
// reader (zcat, zgrep, Python's gzip, a browser) reads the file as one. A
// subagent's records are in the same file, each marked with the subagent's id
// (ext.braid.agent). Images and other large payloads are kept once each in
// .braid/blobs, and named in the records (see blobs.ts).
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants, gunzipSync, gzipSync } from "node:zlib";
import { adopt, keepIn, MIN, stash, unstash } from "./blobs.ts";
import { braidOf, slim, toJsonl, withBraid, type Rec } from "./records.ts";
import { ensureStore, type Repo } from "./repo.ts";

export const recordsFile = (repo: Repo, session: string): string => join(repo.sessions, `${session}.jsonl.gz`);
/** Where braid 0.2 kept a session's records, uncompressed. */
const plainFile = (repo: Repo, session: string): string => join(repo.sessions, `${session}.jsonl`);

export interface Read {
  records: Rec[];
  /** The last save was cut short, as by a crash while it wrote: what it wrote whole is read, the rest is not. */
  truncated: boolean;
}

/**
 * The bytes of a session's file, decompressed, and whether its last gzip
 * member was cut short. Lines an older braid appended to an uncompressed
 * <id>.jsonl, as one still running in an agent does until the agent reloads
 * its plugins, follow: the next save folds them in.
 */
function bytes(repo: Repo, session: string): { parts: Buffer[]; truncated: boolean } {
  const gz = recordsFile(repo, session);
  const plain = plainFile(repo, session);
  const after = existsSync(plain) ? readFileSync(plain) : Buffer.alloc(0);
  if (!existsSync(gz)) return { parts: [after], truncated: false };
  const buf = readFileSync(gz);
  try {
    return { parts: [gunzipSync(buf), after], truncated: false };
  } catch {
    // A member cut short: what decodes is kept, up to its last whole line.
    const partial = gunzipSync(buf, { finishFlush: constants.Z_SYNC_FLUSH });
    return { parts: [partial.subarray(0, partial.lastIndexOf(10) + 1), after], truncated: true };
  }
}

/** The file that holds a session: compressed, or as braid 0.2 kept it until its next save. */
export function sessionFile(repo: Repo, session: string): string {
  const gz = recordsFile(repo, session);
  return existsSync(gz) || !existsSync(plainFile(repo, session)) ? gz : plainFile(repo, session);
}

/**
 * Each line of a buffer with something on it, decoded on its own: a long
 * session's file holds more text than one string can (512 MB), and no line
 * comes near that.
 */
function* linesOf(buf: Buffer): Generator<string> {
  for (let start = 0; start < buf.length; ) {
    const nl = buf.indexOf(10, start);
    const end = nl === -1 ? buf.length : nl;
    const line = buf.toString("utf8", start, end);
    if (line.trim()) yield line;
    start = end + 1;
  }
}

export interface ReadOpts {
  /**
   * Each record with only what braid reads of its agent's line outside forks
   * and braid verify (see slim): a third of the memory, or less.
   */
  lean?: boolean;
}

/**
 * Calls `each` with every record of a session, in the order saved, without
 * holding its lines: a payload a record holds, as braid before 0.6.2 saved
 * them, is kept in the project's blobs as it is read, and named. Returns
 * whether the last save was cut short.
 */
function scan(repo: Repo, session: string, opts: ReadOpts, each: (r: Rec) => void): boolean {
  const { parts, truncated } = bytes(repo, session);
  const keep = keepIn(repo);
  for (const buf of parts) {
    for (const line of linesOf(buf)) {
      const r = opts.lean ? slim(JSON.parse(line) as Rec) : (JSON.parse(line) as Rec);
      each(line.length >= MIN ? stash(r, keep) : r);
    }
  }
  return truncated;
}

/** Every record of a session, its subagents' included, in the order saved. */
export function readFile(repo: Repo, session: string, opts: ReadOpts = {}): Rec[] {
  return readChecked(repo, session, opts).records;
}

/** As readFile, and whether the last save was cut short. */
export function readChecked(repo: Repo, session: string, opts: ReadOpts = {}): Read {
  const records: Rec[] = [];
  const truncated = scan(repo, session, opts, (r) => records.push(r));
  return { records, truncated };
}

/** The session's own records. */
export function readRecords(repo: Repo, session: string, opts: ReadOpts = {}): Rec[] {
  const records: Rec[] = [];
  scan(repo, session, opts, (r) => {
    if (!braidOf(r).agent) records.push(r);
  });
  return records;
}

/** The records of each subagent the session spawned, by its id. */
export function readAgents(repo: Repo, session: string, opts: ReadOpts = {}): Map<string, Rec[]> {
  const agents = new Map<string, Rec[]>();
  scan(repo, session, opts, (r) => {
    const agent = braidOf(r).agent;
    if (agent && agents.has(agent)) agents.get(agent)!.push(r);
    else if (agent) agents.set(agent, [r]);
  });
  return agents;
}

/** A session's own records and each subagent's, read once, and whether the last save was cut short. */
export function readSession(repo: Repo, session: string, opts: ReadOpts = {}): { records: Rec[]; agents: Map<string, Rec[]>; truncated: boolean } {
  const records: Rec[] = [];
  const agents = new Map<string, Rec[]>();
  const truncated = scan(repo, session, opts, (r) => {
    const agent = braidOf(r).agent;
    if (!agent) records.push(r);
    else if (agents.has(agent)) agents.get(agent)!.push(r);
    else agents.set(agent, [r]);
  });
  return { records, agents, truncated };
}

/** A session's first record, its header, read from the start of its file alone. */
export function firstRecord(repo: Repo, session: string): Rec | undefined {
  const file = sessionFile(repo, session);
  if (!existsSync(file)) return undefined;
  const head = Buffer.alloc(64 * 1024);
  const fd = openSync(file, "r");
  let n: number;
  try {
    n = readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  let text: Buffer | undefined;
  try {
    text = file.endsWith(".gz") ? gunzipSync(head.subarray(0, n), { finishFlush: constants.Z_SYNC_FLUSH }) : head.subarray(0, n);
  } catch {
    text = undefined;
  }
  const nl = text ? text.indexOf(10) : -1;
  if (text && nl > 0) return JSON.parse(text.toString("utf8", 0, nl)) as Rec;
  // A first line longer than the start read: the whole file.
  return readFile(repo, session, { lean: true })[0];
}

/**
 * Appends records to a session, and each subagent's, marked with its id, as
 * one gzip member, each payload in them kept in the project's blobs and named.
 * Records read from sessions of other projects name blobs those keep: `from`
 * lists them, and each blob is copied here.
 */
export function appendRecords(repo: Repo, session: string, records: Rec[], agents = new Map<string, Rec[]>(), from: Repo[] = []): void {
  if (records.length === 0 && ![...agents.values()].some((rs) => rs.length)) return;
  ensureStore(repo);
  const keep = keepIn(repo);
  const lines = [...records, ...[...agents].flatMap(([id, rs]) => rs.map((r) => withBraid(r, { agent: id })))].map((r) => stash(r, keep));
  adopt(repo, lines, from);
  const gz = recordsFile(repo, session);
  // What an older braid wrote uncompressed goes in first, as a member of its own.
  const plain = plainFile(repo, session);
  if (existsSync(plain)) {
    const before = readFileSync(plain);
    if (existsSync(gz)) appendFileSync(gz, gzipSync(before));
    else writeFileSync(gz, gzipSync(before));
    rmSync(plain);
  }
  appendFileSync(gz, gzipSync(toJsonl(lines)));
}

export interface Repacked {
  /** The file's size before, and after: the same when its records held no payload. */
  before: number;
  after: number;
}

/**
 * A session's file written again, as one gzip member, with each payload its
 * records hold kept in the project's blobs and named, as braid 0.6.2 and later
 * save them: a session saved before reads back in a fraction of the memory.
 * The new file replaces the old only when each of its lines reads back as the
 * line it replaces, its payloads put back, and no save wrote to the old one
 * meanwhile. A file whose last save was cut short, or that braid 0.2 began,
 * stays as it is: its next save puts it right first. Undefined when it stays.
 */
export function repack(repo: Repo, session: string): Repacked | undefined {
  const file = recordsFile(repo, session);
  if (!existsSync(file) || existsSync(plainFile(repo, session))) return undefined;
  const before = statSync(file).size;
  const { parts, truncated } = bytes(repo, session);
  if (truncated) return undefined;
  const keep = keepIn(repo);
  const out: string[] = [];
  let changed = false;
  for (const line of linesOf(parts[0]!)) {
    const r = JSON.parse(line) as Rec;
    const named = stash(r, keep);
    changed ||= named !== r;
    out.push(named === r ? line : JSON.stringify(named));
  }
  if (!changed) return { before, after: before };
  let i = 0;
  for (const line of linesOf(parts[0]!)) {
    const back = out[i++]!;
    if (back !== line && JSON.stringify(unstash(JSON.parse(back) as unknown, [repo])) !== line)
      throw new Error(`braid repack ${session.slice(0, 8)}: line ${i} would not read back as it was; the file stays as it is`);
  }
  if (i !== out.length) throw new Error(`braid repack ${session.slice(0, 8)}: the lines would not read back as they were; the file stays as it is`);
  const tmp = `${file}.${process.pid}.repack`;
  writeFileSync(tmp, gzipSync(`${out.join("\n")}\n`));
  if (statSync(file).size !== before) {
    rmSync(tmp, { force: true });
    return undefined;
  }
  renameSync(tmp, file);
  return { before, after: statSync(file).size };
}
