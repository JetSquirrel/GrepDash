/**
 * Writes demo telemetry into a GreptimeDB, live: host metrics (InfluxDB line protocol), app logs (SQL)
 * and request traces (OTLP/HTTP protobuf, into opentelemetry_traces). For trying GrepDash locally.
 *
 *   bun scripts/datagen.ts [http://localhost:4000] [--backfill-minutes 60] [--once]
 */
import { sendTraces, type Attr, type SpanSpec } from "./otlp";

const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith("http")) ?? "http://localhost:4000").replace(/\/$/, "");
const flag = (name: string, def: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : def;
};
const BACKFILL_MIN = flag("--backfill-minutes", 60);
const ONCE = args.includes("--once");
const DB = "public";
const STEP_MS = 5000;

let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
const hex = (bytes: number) => Array.from({ length: bytes * 2 }, () => Math.floor(rnd() * 16).toString(16)).join("");

async function sql(q: string) {
  const r = await fetch(`${BASE}/v1/sql?db=${DB}`, { method: "POST", body: new URLSearchParams({ sql: q }) });
  const body = (await r.json()) as { code?: number; error?: string };
  if (body.code) throw new Error(body.error);
}

// ---------------------------------------------------------------- metrics
const HOSTS = ["web-1", "web-2", "web-3", "db-1"];
const ROUTES = ["/api/cart", "/api/checkout", "/api/products", "/api/login"];
const counters = new Map<string, number>();

function metricLines(tMs: number): string[] {
  const ns = BigInt(tMs) * 1_000_000n;
  const lines: string[] = [];
  const minute = tMs / 60_000;
  HOSTS.forEach((host, h) => {
    const cpu = Math.max(1, Math.min(99, 35 + 20 * Math.sin(minute / 9 + h) + (rnd() - 0.5) * 12 + (host === "db-1" ? 15 : 0)));
    const mem = 2048 + h * 512 + 300 * Math.sin(minute / 30 + h) + rnd() * 40;
    const disk = 40 + h * 7 + ((tMs / 3_600_000) % 5);
    lines.push(`host_stats,host=${host},region=${h < 2 ? "us-east" : "eu-west"} cpu=${cpu.toFixed(2)},mem_mb=${mem.toFixed(1)},disk_pct=${disk.toFixed(2)} ${ns}`);
    if (host.startsWith("web")) {
      for (const route of ROUTES) {
        for (const status of ["200", "500"]) {
          const key = `${host}${route}${status}`;
          const inc = status === "200" ? 20 + rnd() * 30 : rnd() < 0.3 ? Math.floor(rnd() * 3) : 0;
          counters.set(key, (counters.get(key) ?? 0) + Math.round(inc));
          lines.push(`http_requests_total,host=${host},route=${route},status=${status} greptime_value=${counters.get(key)} ${ns}`);
        }
      }
      const p99 = 120 + 80 * Math.sin(minute / 7 + h) + rnd() * 60;
      lines.push(`http_latency_ms,host=${host} p50=${(p99 / 4).toFixed(1)},p95=${(p99 / 1.6).toFixed(1)},p99=${p99.toFixed(1)} ${ns}`);
    }
  });
  return lines;
}

async function writeMetrics(fromMs: number, toMs: number) {
  const lines: string[] = [];
  for (let t = fromMs; t <= toMs; t += STEP_MS) lines.push(...metricLines(t));
  for (let i = 0; i < lines.length; i += 20_000) {
    const r = await fetch(`${BASE}/v1/influxdb/write?db=${DB}&precision=ns`, { method: "POST", body: lines.slice(i, i + 20_000).join("\n") });
    if (r.status >= 300) throw new Error(`influx write ${r.status}: ${await r.text()}`);
  }
}

// ---------------------------------------------------------------- logs
const SERVICES = ["frontend", "cart", "checkout", "payments", "inventory"];
const LOG_TEMPLATES: [string, string, number][] = [
  ["info", "GET {route} 200 in {ms}ms", 45],
  ["info", "POST /api/checkout 201 order={id}", 12],
  ["debug", "cache hit key=user:{n}", 15],
  ["warn", "slow query {ms}ms on orders (rows={n})", 9],
  ["warn", "retrying upstream call attempt={n}", 6],
  ["error", "payment gateway timeout after {ms}ms", 3],
  ["error", "failed to reserve stock for sku-{n}: conflict", 2],
];
const pickTemplate = () => {
  let r = rnd() * 92;
  for (const t of LOG_TEMPLATES) if ((r -= t[2]) < 0) return t;
  return LOG_TEMPLATES[0];
};
const esc = (s: string) => s.replace(/'/g, "''");

async function ensureLogs() {
  await sql(
    `CREATE TABLE IF NOT EXISTS app_logs ("ts" TIMESTAMP(3) TIME INDEX, "level" STRING, "service" STRING, "host" STRING, ` +
      `"message" STRING FULLTEXT INDEX, "trace_id" STRING, "latency_ms" DOUBLE, PRIMARY KEY("service", "host"))`,
  );
}

async function writeLogs(fromMs: number, toMs: number, traceIds: string[]) {
  const vals: string[] = [];
  for (let t = fromMs; t <= toMs; t += 400 + rnd() * 1200) {
    const [level, tpl] = pickTemplate();
    const ms = Math.round(5 + rnd() * (level === "error" ? 3000 : 400));
    const msg = tpl
      .replace("{route}", pick(ROUTES))
      .replace("{ms}", String(ms))
      .replace("{id}", hex(4))
      .replace("{n}", String(Math.floor(rnd() * 999)));
    const tid = traceIds.length && rnd() < 0.5 ? pick(traceIds) : "";
    vals.push(`(${Math.round(t)}, '${level}', '${pick(SERVICES)}', '${pick(HOSTS)}', '${esc(msg)}', ${tid ? `'${tid}'` : "NULL"}, ${ms})`);
  }
  for (let i = 0; i < vals.length; i += 2000) await sql(`INSERT INTO app_logs VALUES ${vals.slice(i, i + 2000).join(",")}`);
}

// ---------------------------------------------------------------- traces
/** One request: frontend, then cart / inventory, or checkout with payments and inventory, and db calls. */
function makeTrace(startMs: number): SpanSpec[] {
  const traceId = hex(16);
  const spans: SpanSpec[] = [];
  const failing = rnd() < 0.08;
  const route = pick(ROUTES);
  const add = (service: string, name: string, kind: number, parentId: string | undefined, startOff: number, dur: number, error = false, attributes: Attr[] = []) => {
    const spanId = hex(8);
    const s0 = BigInt(Math.round((startMs + startOff) * 1e6));
    spans.push({
      service,
      traceId,
      spanId,
      parentId,
      name,
      kind,
      startNs: s0,
      endNs: s0 + BigInt(Math.round(Math.max(dur, 0.2) * 1e6)),
      error,
      attributes,
      events: error
        ? [{ name: "exception", tNs: s0 + BigInt(Math.round(dur * 0.9e6)), attributes: [["exception.type", "TimeoutError"], ["exception.message", "upstream timed out"]] }]
        : [],
    });
    return spanId;
  };
  // A browser session: one of six people, a new session every 10 minutes. The page's own spans carry it.
  const person = Math.floor(rnd() * 6);
  const session: Attr[] = [["session.id", `s${Math.floor(startMs / 600_000).toString(16)}${person}`.padEnd(16, "0")], ["enduser.id", `user-${person + 1}@example.com`]];
  if (rnd() < 0.25) add("web", "documentLoad", 1, undefined, -400, 350 + rnd() * 600, false, [...session, ["location.href", `https://shop.example.com${route.replace("/api", "")}`]]);
  if (rnd() < 0.6) add("web", `click ${pick(["Add to cart", "Checkout", "Sign in", "Search"])}`, 1, undefined, -40, 2, false, session);
  const total = 30 + rnd() * 200 + (failing ? 1500 : 0);
  const page = add("web", `HTTP GET ${route}`, 3, undefined, -5, total + 10, failing, [...session, ["http.method", "GET"], ["http.url", `https://shop.example.com${route}`]]);
  const root = add("frontend", `HTTP GET ${route}`, 2, page, 0, total, failing, [
    ["http.method", "GET"],
    ["http.route", route],
    ["http.status_code", failing ? 500 : 200],
  ]);
  if (route === "/api/checkout") {
    const co = add("checkout", "PlaceOrder", 2, root, 3, total - 8, failing);
    add("inventory", "ReserveStock", 2, co, 6, 15 + rnd() * 30, false, [["sku.count", 1 + Math.floor(rnd() * 5)]]);
    const pay = add("payments", "Charge", 2, co, 50, total - 70, failing, [["payment.provider", pick(["stripe", "adyen"])]]);
    add("payments", "POST gateway/charge", 3, pay, 55, total - 90, failing, [["peer.service", "gateway"]]);
    add("checkout", "INSERT orders", 3, co, total - 15, 6, false, [["db.system", "postgresql"]]);
  } else {
    const svc = route === "/api/cart" ? "cart" : route === "/api/login" ? "frontend" : "inventory";
    const mid = add(svc, route === "/api/login" ? "Authenticate" : "GetItems", 2, root, 2, total - 6, failing);
    add(svc, "SELECT items", 3, mid, 4, 3 + rnd() * (total / 2), false, [["db.system", "postgresql"]]);
    if (rnd() < 0.5) add(svc, "GET redis", 3, mid, 1, 1 + rnd() * 2, false, [["db.system", "redis"]]);
  }
  return spans;
}

async function writeTraces(fromMs: number, toMs: number): Promise<string[]> {
  const spans: SpanSpec[] = [];
  for (let t = fromMs; t <= toMs; t += 1500 + rnd() * 3000) spans.push(...makeTrace(t));
  await sendTraces(BASE, DB, spans, "grepdash-datagen", [["deployment.environment", "demo"]]);
  return [...new Set(spans.map((s) => s.traceId))];
}

// ---------------------------------------------------------------- main
async function tick(fromMs: number, toMs: number) {
  await writeMetrics(fromMs, toMs);
  const traceIds = await writeTraces(fromMs, toMs);
  await writeLogs(fromMs, toMs, traceIds);
}

await ensureLogs();
let last = Date.now();
await tick(last - BACKFILL_MIN * 60_000, last);
console.log(`backfilled ${BACKFILL_MIN} min into ${BASE}`);
if (!ONCE) {
  setInterval(async () => {
    const now = Date.now();
    try {
      await tick(last + 1, now);
      last = now;
    } catch (e) {
      console.error(String(e));
    }
  }, STEP_MS);
}
