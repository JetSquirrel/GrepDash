/**
 * Turns gateway access logs into client sessions, to read what each person's app requested on the Sessions
 * page. Takes files of { data: { entries: [{ timestamp, fields, message }] } }, message being the log's JSON.
 *
 *   bun scripts/import-access-logs.ts logs.json … --db incident [--url http://localhost:4000] [--dry-run]
 *     --user member-id        the field that says who it was; becomes user-1, user-2, …
 *     --service x-module      the field that names the span's service (native when a line has none)
 *     --present account-id    fields written only as present or not, never their value
 *     --keep app_version,…    fields written as they are
 *     --query currency,…      URL parameters written as they are
 *
 * Only what is listed is written. Everything else in a line (IPs, devices, tokens, other parameters) is left
 * out, numbers and ids in paths become *, and trace ids are new ones. Times are the real ones.
 * It only writes into a database it creates, so it never mixes with other data.
 */
import { readFile } from "node:fs/promises";
import { sendTraces, type Attr, type SpanSpec } from "./otlp";

const VALUED = ["db", "url", "user", "service", "present", "keep", "query"] as const;
const opts: Partial<Record<(typeof VALUED)[number], string>> = {};
const files: string[] = [];
let dryRun = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const name = VALUED.find((v) => a === `--${v}`);
  if (name) {
    const v = args[++i];
    if (v == null) throw new Error(`${a} needs a value`);
    opts[name] = v;
  } else if (a === "--dry-run") dryRun = true;
  else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
  else files.push(a);
}
const list = (s = "") => s.split(",").map((x) => x.trim()).filter(Boolean);
const base = (opts.url ?? "http://localhost:4000").replace(/\/$/, "");
const db = opts.db ?? "";
const userField = opts.user ?? "member-id";
const serviceField = opts.service ?? "x-module";
const present = list(opts.present);
const keep = list(opts.keep);
const query = list(opts.query);
if (!files.length) throw new Error("Name at least one file of logs");
if (!/^[a-z][a-z0-9_]*$/.test(db)) throw new Error("--db needs a name of lowercase letters, digits and _");

const SESSION_GAP_MS = 30 * 60_000;
const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const safePath = (p: string) => p.split("/").map((s) => (/^\d+$/.test(s) || /^(?=.*\d)[\w-]{16,}$/.test(s) ? "*" : s)).join("/");

interface Entry {
  timestamp: string;
  fields?: Record<string, unknown>;
  message?: string;
}
interface Line {
  endNs: bigint;
  f: Record<string, unknown>;
}

function toNs(iso: string): bigint {
  const m = /^(.*?:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(iso);
  const ms = m ? Date.parse(m[1] + m[3]) : NaN;
  if (!m || Number.isNaN(ms)) throw new Error(`Not a time: ${iso}`);
  return BigInt(ms) * 1_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

const lines: Line[] = [];
const seen = new Set<string>();
let skipped = 0;
for (const file of files) {
  const doc = JSON.parse(await readFile(file, "utf8")) as { data: { entries: Entry[] | null }; _warnings?: string[] };
  if (doc._warnings?.length) console.warn(`${file}: ${doc._warnings.join("; ")}`);
  for (const e of doc.data.entries ?? []) {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(e.message ?? "{}");
    } catch {
      // The fields alone will do.
    }
    const f = { ...body, ...e.fields };
    const id = String(f.request_id ?? "");
    if (!f[userField] || !f.path || (id && seen.has(id))) {
      skipped++;
      continue;
    }
    if (id) seen.add(id);
    lines.push({ endNs: toNs(e.timestamp), f });
  }
}
lines.sort((a, b) => (a.endNs < b.endNs ? -1 : a.endNs > b.endNs ? 1 : 0));

const people = new Map<string, { name: string; session: string; last: bigint }>();
const traces = new Map<string, string>();
const spans: SpanSpec[] = [];
let sessions = 0;
for (const { endNs, f } of lines) {
  const who = String(f[userField]);
  let p = people.get(who);
  if (!p) people.set(who, (p = { name: `user-${people.size + 1}`, session: "", last: 0n }));
  if (!p.session || endNs - p.last > BigInt(SESSION_GAP_MS) * 1_000_000n) {
    p.session = hex(8);
    sessions++;
  }
  p.last = endNs;

  const original = String(f.traceId ?? "");
  const traceId = (original && traces.get(original)) || hex(16);
  if (original) traces.set(original, traceId);

  const method = String(f.method ?? "GET");
  const path = safePath(String(f.path));
  const status = Number(f.status ?? 0);
  const params = new URLSearchParams(String(f.uri ?? "").split("?")[1] ?? "");
  const kept = new URLSearchParams(query.flatMap((k) => (params.has(k) ? [[k, params.get(k)!]] : [])));
  const attributes: Attr[] = [
    ["session.id", p.session],
    ["enduser.id", p.name],
    ["http.method", method],
    ["http.route", path],
    ["http.url", kept.size ? `${path}?${kept}` : path],
    ["http.status_code", status],
  ];
  for (const k of present) attributes.push([`has.${k}`, f[k] != null && f[k] !== ""]);
  for (const k of keep) if (f[k] != null && f[k] !== "") attributes.push([k, String(f[k])]);

  // The line is written when the request ends; cost is how long it took, in ms.
  const cost = Number(f.cost);
  const durNs = BigInt(Math.round((Number.isFinite(cost) && cost > 0 ? cost : 0.2) * 1e6));
  spans.push({
    service: `app-${String(f[serviceField] || "native")}`,
    traceId,
    spanId: hex(8),
    name: `${method} ${path}`,
    kind: 3,
    startNs: endNs - durNs,
    endNs,
    error: status >= 400,
    attributes,
    events: [],
  });
}
const failed = spans.filter((s) => s.error).length;
console.log(`${spans.length} requests (${failed} failed), ${people.size} people, ${sessions} sessions; ${skipped} lines skipped`);

if (dryRun) {
  console.log(JSON.stringify(spans.slice(0, 2), (_, v) => (typeof v === "bigint" ? String(v) : v), 2));
} else if (!spans.length) {
  throw new Error("Nothing to write");
} else {
  const sql = async (q: string) => {
    const r = await fetch(`${base}/v1/sql`, { method: "POST", body: new URLSearchParams({ sql: q }) });
    const body = (await r.json()) as { code?: number; error?: string };
    if (body.code || !r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  };
  // Without IF NOT EXISTS: a database that is already there is an error, not a place to add to.
  await sql(`CREATE DATABASE ${db}`);
  await sendTraces(base, db, spans, "grepdash-import-access-logs", [["deployment.environment", "import"]]);
  console.log(`Written to ${base}, database ${db}`);
}
