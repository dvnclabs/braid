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
