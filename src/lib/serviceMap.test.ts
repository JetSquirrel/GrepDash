import { expect, test } from "nsh/test";
import type { Connection } from "./greptime";
import { graphFromRows, serviceMap, serviceMapSql, targetSql } from "./serviceMap";

const c = { url: "http://localhost:4000", database: "shop", username: "", password: "", timezone: "UTC" } as Connection;

test("a call without a server span is named by the attributes the table has", () => {
  expect(targetSql(["service_name", "span_attributes.http.url"])).toBe(null);
  const t = targetSql(["span_attributes.db.system", "span_attributes.server.address", "span_attributes.peer.service"])!;
  // The best name first, whatever the order of the table's columns.
  expect(t.indexOf("peer.service")).toBeLessThan(t.indexOf("server.address"));
  expect(t.indexOf("server.address")).toBeLessThan(t.indexOf("db.system"));
  expect(t).not.toContain("db.namespace");
  // Redis's database number and a pod's address are no names.
  expect(t).toContain("~ '[^0-9.:]'");
});

test("the map's queries read the whole range, and only columns the table has", () => {
  const plain = serviceMapSql([], 3600);
  expect(plain.nodes).toContain("INTERVAL '3600 seconds'");
  expect(plain.nodes).not.toContain("LIMIT");
  expect(plain.nodes).not.toContain("UNION ALL");
  expect(plain.nodes).not.toContain("span_attributes");
  const named = serviceMapSql(["span_attributes.server.address"], 3600);
  expect(named.edges).toContain("UNION ALL");
  expect(named.edges).toContain("span_kind = 'SPAN_KIND_CLIENT'");
  expect(serviceMapSql([], 60, 'odd"table').edges).toContain('FROM "odd""table"');
  // A client span answered by a server span is not a call to something without spans, even within one service.
  expect(named.edges).toContain("k.span_kind IN ('SPAN_KIND_CLIENT', 'SPAN_KIND_SERVER')");
  // Parents are read from no further back than the range is long, and never more than an hour.
  expect(serviceMapSql([], 60).nodes).toContain("INTERVAL '120 seconds'");
  expect(serviceMapSql([], 86400).nodes).toContain("INTERVAL '90000 seconds'");
});

test("rows become the map's graph, with the nodes that have no spans told apart", () => {
  const { graph, inferred } = graphFromRows(
    [
      { dst: "frontend", calls: 100, errors: 5, p50: 10, p95: 50, inferred: 0, entries: 100 },
      { dst: "valkey-cart", calls: 40, errors: 0, p50: 0.2, p95: 0.5, inferred: 40, entries: 0 },
      // Instrumented, though some calls to it left no server span.
      { dst: "flagd", calls: 10, errors: 1, p50: 1, p95: 2, inferred: 4, entries: 0 },
    ],
    [
      { src: "frontend", dst: "flagd", calls: 10, errors: 1, p50: 1, p95: 2 },
      { src: "cart", dst: "valkey-cart", calls: 40, errors: 0, p50: 0.2, p95: 0.5 },
    ],
    90,
    50,
  );
  expect(inferred).toEqual(["valkey-cart"]);
  expect(graph.traces).toBe(90);
  const frontend = graph.nodes.find((n) => n.service === "frontend")!;
  expect(frontend.entry).toBe(true);
  expect(frontend.rate).toBe(2);
  expect(graph.edges[0]).toEqual({ from: "frontend", to: "flagd", calls: 10, errors: 1, p50: 1, p95: 2, rate: 0.2 });
  // A caller with no request in the range still has a node, or its calls would not be drawn.
  expect(graph.nodes.find((n) => n.service === "cart")!.requests).toBe(0);
});

test("a range with too many spans is cut to the newest, and says so", async () => {
  const seen: string[] = [];
  const answer = (q: string): Record<string, unknown> | null => {
    // Twice as many spans a second in the newest quarter hour as before it.
    const seconds = Number(/INTERVAL '(\d+) seconds'/.exec(q)?.[1]);
    if (q.includes("AS spans FROM")) return { spans: Math.min(seconds, 900) * 2 + Math.max(0, seconds - 900) };
    if (q.includes("AS traces")) return { traces: 7, first_span: "1798113400000000000", last_span: "1798113500000000000" };
    return null;
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const q = new URLSearchParams(init.body).get("sql")!;
    seen.push(q);
    const row = answer(q);
    const names = Object.keys(row ?? { dst: 0 });
    const records = { schema: { column_schemas: names.map((name) => ({ name, data_type: "String" })) }, rows: row ? [Object.values(row)] : [] };
    return new Response(JSON.stringify({ output: [{ records }] }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const cut = await serviceMap(c, 3600, "opentelemetry_traces", 1000);
    // 4500 spans in the hour: 800 s has 1600 of them, so it is cut again, to 500 s.
    expect(cut.shortenedTo).toBe(500);
    expect(seen.filter((q) => q.startsWith("WITH")).every((q) => q.includes("INTERVAL '500 seconds'"))).toBe(true);
    expect(cut.graph.seconds).toBe(100);
    expect((await serviceMap(c, 300, "opentelemetry_traces", 1000)).shortenedTo).toBe(null);
  } finally {
    globalThis.fetch = real;
  }
});


test("a burst of spans is cut until it fits, and the map's joins run one at a time", async () => {
  let running = 0;
  let most = 0;
  const counted: number[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const q = new URLSearchParams(init.body).get("sql")!;
    const seconds = Number(/INTERVAL '(\d+) seconds'/.exec(q)?.[1]);
    // Every span of the 30 days came in the newest 10 seconds: 100 000 of them.
    const row: Record<string, unknown> | null = q.includes("AS spans FROM") ? { spans: Math.min(seconds, 10) * 10_000 } : q.includes("AS traces") ? { traces: 1, first_span: "0", last_span: "0" } : null;
    if (q.includes("AS spans FROM")) counted.push(seconds);
    if (q.startsWith("WITH")) most = Math.max(most, ++running);
    await new Promise((done) => setTimeout(done, 1));
    if (q.startsWith("WITH")) running--;
    const names = Object.keys(row ?? { dst: 0 });
    const records = { schema: { column_schemas: names.map((name) => ({ name, data_type: "String" })) }, rows: row ? [Object.values(row)] : [] };
    return new Response(JSON.stringify({ output: [{ records }] }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const cut = await serviceMap(c, 30 * 86400, "opentelemetry_traces", 1000);
    // The last count is of the range the map reads, and it fits.
    expect(cut.shortenedTo).toBe(counted[counted.length - 1]);
    expect(Math.min(cut.shortenedTo!, 10) * 10_000 <= 1000 || cut.shortenedTo === 1).toBe(true);
    expect(most).toBe(1);
  } finally {
    globalThis.fetch = real;
  }
});

test("a map that is no longer wanted stops its queries", async () => {
  const real = globalThis.fetch;
  const signals: (AbortSignal | undefined)[] = [];
  globalThis.fetch = ((_url: unknown, init: { signal?: AbortSignal }) => {
    signals.push(init.signal);
    return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as unknown as typeof fetch;
  try {
    const abort = new AbortController();
    const pending = serviceMap(c, 3600, "opentelemetry_traces", 1000, abort.signal).then(() => "done", (e) => String(e.message));
    abort.abort();
    expect(await pending).toBe("Cancelled");
    expect(signals[0]).toBe(abort.signal);
  } finally {
    globalThis.fetch = real;
  }
});
