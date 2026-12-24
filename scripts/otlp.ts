// Spans as OTLP/HTTP protobuf, encoded by hand, for the scripts that write traces into a GreptimeDB.

class Pb {
  bytes: number[] = [];
  private varint(v: bigint | number) {
    let n = BigInt(v);
    while (n > 127n) {
      this.bytes.push(Number(n & 127n) | 128);
      n >>= 7n;
    }
    this.bytes.push(Number(n));
  }
  private tag(field: number, wire: number) {
    this.varint((field << 3) | wire);
  }
  uint(field: number, v: number | bigint) {
    this.tag(field, 0);
    this.varint(v);
    return this;
  }
  fixed64(field: number, v: bigint) {
    this.tag(field, 1);
    for (let i = 0; i < 8; i++) this.bytes.push(Number((v >> BigInt(8 * i)) & 255n));
    return this;
  }
  raw(field: number, data: Uint8Array | number[]) {
    this.tag(field, 2);
    this.varint(data.length);
    for (const b of data) this.bytes.push(b);
    return this;
  }
  str(field: number, s: string) {
    return this.raw(field, new TextEncoder().encode(s));
  }
  msg(field: number, build: (p: Pb) => void) {
    const p = new Pb();
    build(p);
    return this.raw(field, p.bytes);
  }
}
const hexBytes = (h: string) => Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
export type Attr = [string, string | number | boolean];
const attrs = (p: Pb, field: number, kv: Attr[]) => {
  for (const [k, v] of kv)
    p.msg(field, (a) => {
      a.str(1, k);
      a.msg(2, (val) => {
        if (typeof v === "string") val.str(1, v);
        else if (typeof v === "boolean") val.uint(2, v ? 1 : 0);
        else val.uint(3, BigInt(Math.round(v)));
      });
    });
};

export interface SpanSpec {
  service: string;
  traceId: string;
  spanId: string;
  parentId?: string;
  name: string;
  kind: number;
  startNs: bigint;
  endNs: bigint;
  error: boolean;
  attributes: Attr[];
  events: { name: string; tNs: bigint; attributes: Attr[] }[];
}

function encodeTraces(spans: SpanSpec[], scopeName: string, resource: Attr[]): Uint8Array {
  const byService = new Map<string, SpanSpec[]>();
  for (const s of spans) byService.set(s.service, [...(byService.get(s.service) ?? []), s]);
  const req = new Pb();
  for (const [service, list] of byService) {
    req.msg(1, (rs) => {
      rs.msg(1, (res) => attrs(res, 1, [["service.name", service], ...resource]));
      rs.msg(2, (ss) => {
        ss.msg(1, (scope) => scope.str(1, scopeName).str(2, "0.1.0"));
        for (const s of list)
          ss.msg(2, (sp) => {
            sp.raw(1, hexBytes(s.traceId)).raw(2, hexBytes(s.spanId));
            if (s.parentId) sp.raw(4, hexBytes(s.parentId));
            sp.str(5, s.name).uint(6, s.kind).fixed64(7, s.startNs).fixed64(8, s.endNs);
            attrs(sp, 9, s.attributes);
            for (const e of s.events)
              sp.msg(11, (ev) => {
                ev.fixed64(1, e.tNs).str(2, e.name);
                attrs(ev, 3, e.attributes);
              });
            sp.msg(15, (st) => {
              if (s.error) st.str(2, "request failed");
              st.uint(3, s.error ? 2 : 1);
            });
          });
      });
    });
  }
  return new Uint8Array(req.bytes);
}

/** Writes spans into a database's opentelemetry_traces table. */
export async function sendTraces(base: string, db: string, spans: SpanSpec[], scopeName: string, resource: Attr[]) {
  for (let i = 0; i < spans.length; i += 3000) {
    const r = await fetch(`${base}/v1/otlp/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/x-protobuf", "x-greptime-db-name": db, "x-greptime-pipeline-name": "greptime_trace_v1" },
      body: encodeTraces(spans.slice(i, i + 3000), scopeName, resource),
    });
    if (r.status >= 300) throw new Error(`otlp traces ${r.status}: ${await r.text()}`);
  }
}
