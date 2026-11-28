// Images, and any other large base64 payload a conversation holds, each kept
// once, as a file of its own: .braid/blobs/<sha256>.<ext>, its bytes as they
// are. A record names one by "braid-blob:<sha256>.<ext>" where the base64 was,
// or after the "data:<type>;base64," of a data URL. A session's file then
// holds the conversation's text, small to read back however many screenshots
// it shows its model, and an image shown again is kept once. A fork puts the
// bytes back in the file it writes for the agent to resume.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Repo } from "./repo.ts";

/** Base64 shorter than this stays where it is: a few KB is no cost. */
export const MIN = 4096;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL = /^data:[^;,]{1,100};base64,/;
const NAME = /^braid-blob:([0-9a-f]{64}\.[a-z0-9]+)$/;
/** Payloads that seal the record they are in, as a thinking block's signature: each is the only one of its kind, and stays. */
const SEALS = new Set(["signature", "encrypted_content"]);

export const blobDir = (repo: Repo): string => join(repo.dir, "blobs");

/** What a payload's first bytes say it is. */
function extension(b: Buffer): string {
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.toString("latin1", 0, 4) === "GIF8") return "gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (b.toString("latin1", 0, 5) === "%PDF-") return "pdf";
  return "bin";
}

/** Where a payload goes once named: written into a project's blobs, or nowhere, to compare records by name alone. */
export type Keep = (name: string, bytes: Buffer) => boolean;

/** Keeps each payload in `repo`'s blobs, written once. Where braid cannot write, the payload stays in its record. */
export function keepIn(repo: Repo): Keep {
  const dir = blobDir(repo);
  const kept = new Set<string>();
  return (name, bytes) => {
    if (kept.has(name)) return true;
    const file = join(dir, name);
    try {
      if (!existsSync(file)) {
        mkdirSync(dir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, bytes);
        renameSync(tmp, file);
      }
    } catch {
      return false;
    }
    kept.add(name);
    return true;
  };
}

/** Names each payload without keeping it: a record as it reads once its payloads are kept. */
export const nameOnly: Keep = () => true;

/** A string's payload as a name, or undefined to leave it: base64 that decodes and encodes back to itself, as is or in a data URL. */
function named(s: string, keep: Keep): string | undefined {
  if (s.length < MIN) return undefined;
  const prefix = s.startsWith("data:") ? (DATA_URL.exec(s)?.[0] ?? "") : "";
  const body = prefix ? s.slice(prefix.length) : s;
  if (body.length < MIN || !BASE64.test(body)) return undefined;
  const bytes = Buffer.from(body, "base64");
  if (bytes.toString("base64") !== body) return undefined;
  const name = `${createHash("sha256").update(bytes).digest("hex")}.${extension(bytes)}`;
  return keep(name, bytes) ? `${prefix}braid-blob:${name}` : undefined;
}

/**
 * A value with each large payload in it kept by `keep` and named in its
 * place. What holds none is given back as it is, the same object; what holds
 * one is copied along the way to it.
 */
export function stash<T>(value: T, keep: Keep): T {
  if (typeof value === "string") return (named(value, keep) ?? value) as T;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const x = stash(value[i], keep);
      if (x !== value[i]) (out ??= value.slice())[i] = x;
    }
    return (out ?? value) as T;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    let out: Record<string, unknown> | undefined;
    for (const k of Object.keys(obj)) {
      if (SEALS.has(k) || k === "__proto__") continue;
      const x = stash(obj[k], keep);
      if (x !== obj[k]) (out ??= { ...obj })[k] = x;
    }
    return (out ?? value) as T;
  }
  return value;
}

/** The blob a string names, whole or after a data URL's prefix. */
function nameIn(s: string): { prefix: string; name: string } | undefined {
  if (!s.includes("braid-blob:")) return undefined;
  const prefix = s.startsWith("data:") ? (DATA_URL.exec(s)?.[0] ?? "") : "";
  const name = NAME.exec(prefix ? s.slice(prefix.length) : s)?.[1];
  return name ? { prefix, name } : undefined;
}

/** Each blob a value names, once. */
export function blobsIn(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    const n = nameIn(value);
    if (n) out.add(n.name);
  } else if (Array.isArray(value)) for (const v of value) blobsIn(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) blobsIn(v, out);
  return out;
}

/** The project of `repos` that keeps a blob, first first. */
const keeper = (name: string, repos: Repo[]): Repo | undefined => repos.find((r) => existsSync(join(blobDir(r), name)));

/** A value with the payload of each blob it names put back, as base64, from the first of `repos` that keeps it. A name none keeps stays. */
export function unstash<T>(value: T, repos: Repo[]): T {
  const cache = new Map<string, string | undefined>();
  const bytes = (name: string) => {
    if (!cache.has(name)) {
      const at = keeper(name, repos);
      cache.set(name, at ? readFileSync(join(blobDir(at), name)).toString("base64") : undefined);
    }
    return cache.get(name);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const n = nameIn(v);
      const b = n && bytes(n.name);
      return b === undefined || !n ? v : `${n.prefix}${b}`;
    }
    if (Array.isArray(v)) {
      let out: unknown[] | undefined;
      v.forEach((x, i) => {
        const y = walk(x);
        if (y !== x) (out ??= v.slice())[i] = y;
      });
      return out ?? v;
    }
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      let out: Record<string, unknown> | undefined;
      for (const k of Object.keys(obj)) {
        if (k === "__proto__") continue;
        const y = walk(obj[k]);
        if (y !== obj[k]) (out ??= { ...obj })[k] = y;
      }
      return out ?? v;
    }
    return v;
  };
  return walk(value) as T;
}

/** A JSONL text an agent reads, as a fork writes it, with the payload of each blob a line names put back. */
export function unstashText(text: string, repos: Repo[]): string {
  if (!text.includes("braid-blob:")) return text;
  return text
    .split("\n")
    .map((l) => (l.includes("braid-blob:") ? JSON.stringify(unstash(JSON.parse(l) as unknown, repos)) : l))
    .join("\n");
}

/** Copies into `repo` each blob `records` name that it does not keep, from the first of `from` that does. */
export function adopt(repo: Repo, records: unknown, from: Repo[]): void {
  const others = from.filter((r) => r.dir !== repo.dir);
  if (!others.length) return;
  for (const name of blobsIn(records)) {
    const target = join(blobDir(repo), name);
    if (existsSync(target)) continue;
    const at = keeper(name, others);
    if (!at) continue;
    mkdirSync(blobDir(repo), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    copyFileSync(join(blobDir(at), name), tmp);
    renameSync(tmp, target);
  }
}

/** The blobs a value names that `repo` does not keep. */
export function missingBlobs(repo: Repo, value: unknown): string[] {
  return [...blobsIn(value)].filter((name) => !existsSync(join(blobDir(repo), name)));
}
