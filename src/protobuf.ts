// The protobuf wire format, as far as braid writes it: varints, strings,
// bytes and nested messages, enough to write Antigravity CLI's steps. A field
// at its default (0, false, an empty string) is left out, as proto3 does; a
// message is written whenever it is given, empty or not.

export class Message {
  private readonly parts: Uint8Array[] = [];

  private varint(v: number): void {
    const out: number[] = [];
    let n = Math.floor(v);
    while (n >= 0x80) {
      out.push((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    out.push(n);
    this.parts.push(Uint8Array.from(out));
  }

  private tag(field: number, wire: number): void {
    this.varint(field * 8 + wire);
  }

  /** An integer or enum field, which must be zero or more. */
  int(field: number, v: number | undefined): this {
    if (v) {
      if (v < 0 || !Number.isSafeInteger(v)) throw new Error(`protobuf: ${v} is not an integer braid writes`);
      this.tag(field, 0);
      this.varint(v);
    }
    return this;
  }

  bool(field: number, v: boolean | undefined): this {
    return this.int(field, v ? 1 : 0);
  }

  bytes(field: number, v: Uint8Array | undefined): this {
    if (v) {
      this.tag(field, 2);
      this.varint(v.length);
      this.parts.push(v);
    }
    return this;
  }

  str(field: number, v: string | undefined): this {
    return v ? this.bytes(field, Buffer.from(v, "utf8")) : this;
  }

  msg(field: number, v: Message | undefined): this {
    return v ? this.bytes(field, v.encode()) : this;
  }

  encode(): Buffer {
    return Buffer.concat(this.parts);
  }
}

export const message = (): Message => new Message();

/** A protobuf message's fields by number, in order: varints as numbers, length-delimited bytes as Buffers. */
export function decode(buf: Uint8Array): Map<number, (number | Buffer)[]> {
  const out = new Map<number, (number | Buffer)[]>();
  const b = Buffer.from(buf);
  let i = 0;
  const varint = () => {
    let v = 0;
    let scale = 1;
    for (;;) {
      if (i >= b.length) throw new Error("protobuf: truncated varint");
      const c = b[i++]!;
      v += (c & 0x7f) * scale;
      scale *= 0x80;
      if (!(c & 0x80)) return v;
    }
  };
  while (i < b.length) {
    const tag = varint();
    const [field, wire] = [Math.floor(tag / 8), tag % 8];
    let value: number | Buffer;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const n = varint();
      if (i + n > b.length) throw new Error("protobuf: truncated bytes");
      value = b.subarray(i, i + n);
      i += n;
    } else throw new Error(`protobuf: wire type ${wire} is not one braid writes`);
    out.set(field, [...(out.get(field) ?? []), value]);
  }
  return out;
}

/** The field at a path of field numbers in a protobuf message, as text: [19, 2] is a step's prompt. */
export function field(buf: Uint8Array, path: number[]): string | undefined {
  let at: number | Buffer | undefined = Buffer.from(buf);
  for (const n of path) at = at instanceof Buffer ? decode(at).get(n)?.[0] : undefined;
  return at instanceof Buffer ? at.toString("utf8") : at === undefined ? undefined : String(at);
}
