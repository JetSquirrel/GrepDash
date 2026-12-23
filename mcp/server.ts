/**
 * GrepDash MCP server: GreptimeDB for MCP clients (Claude Code, Claude Desktop, editors), over the same
 * HTTP API the GrepDash app uses. Read-only unless started with --allow-write true.
 *
 *   bun mcp/server.ts [--url http://localhost:4000] [--database public] [--transport stdio|http] …
 *
 * `bun mcp/server.ts --help` lists every option. No dependencies beyond Bun.
 */

import app from "../nsh.json";
import { sql, tables, type Records } from "../src/lib/greptime";
import { parseConfig, USAGE, wantsHelp, type Config } from "./config";
import { DraftStore } from "./drafts";
import { renderJson, renderTable } from "./format";
import { maskRows, quoteTable, TABLE_NAME } from "./guard";
import { PROMPTS } from "./prompts";
import { taskCatalog, ToolError, TOOLS, type ToolEnv } from "./tools";

/** Protocol revisions this server speaks, newest first. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `GreptimeDB through GrepDash. Start with health_check and SHOW TABLES (execute_sql), then describe_table.
GreptimeDB SQL quotes identifiers with double quotes; level, service and message are keywords. Range queries use query_range, PromQL uses execute_tql.
Dashboards: write GrepDash HCL (prompt dashboard_format) and check it with validate_dashboard.
Data Tools drafts: create_draft, update_draft (pass the revision you read), preview_draft, then apply_draft only after the user agrees. When this server was set up from GrepDash, the user also finds drafts in its Start a task page, and can edit, preview and apply them there.`;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Request {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}
interface Response {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: Json };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Server {
  /** Answers one JSON-RPC message (or batch); null for notifications. */
  handle(message: unknown): Promise<Response | Response[] | null>;
  env: ToolEnv;
}

function audit(cfg: Config, tool: string, args: Record<string, unknown>, ok: boolean, ms: number, error?: string) {
  if (!cfg.audit) return;
  const clip = (v: unknown) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return JSON.stringify(s.length > 200 ? `${s.slice(0, 200)}...` : s);
  };
  const parts = [`[AUDIT] ${tool}`, ...Object.entries(args).map(([k, v]) => `${k}=${clip(v)}`), `success=${ok}`];
  if (error) parts.push(`error=${clip(error)}`);
  parts.push(`duration_ms=${ms.toFixed(1)}`);
  console.error(parts.join(" | "));
}

// ---------------------------------------------------------------- resources

const RESOURCE_TEMPLATES = [
  { uriTemplate: "greptime://{table}/data", name: "table-data", title: "Table rows", description: "Up to 100 latest rows of a table, as CSV", mimeType: "text/csv" },
  { uriTemplate: "greptime://{table}/schema", name: "table-schema", title: "Table schema", description: "A table's columns and semantic types", mimeType: "application/json" },
  { uriTemplate: "grepdash://drafts/{id}", name: "draft", title: "Task draft", description: "A GrepDash Data Tools draft", mimeType: "application/json" },
];

async function listResources(env: ToolEnv) {
  const out: { uri: string; name: string; title?: string; mimeType: string; description?: string }[] = [
    { uri: "grepdash://tasks", name: "tasks", title: "Task templates and modules", mimeType: "application/json" },
  ];
  for (const d of await env.drafts.list()) out.push({ uri: `grepdash://drafts/${d.id}`, name: `draft ${d.id}`, title: `${d.task} draft, revision ${d.revision}`, mimeType: "application/json" });
  try {
    for (const t of (await tables(env.cfg.conn, env.cfg.conn.database)).slice(0, 500)) {
      if (!TABLE_NAME.test(t.name)) continue;
      out.push({ uri: `greptime://${t.name}/schema`, name: `${t.name} schema`, mimeType: "application/json", description: `${t.type || "table"} in ${env.cfg.conn.database}` });
    }
  } catch {
    // The database is unreachable: the other resources are still listed.
  }
  return out;
}

async function readResource(env: ToolEnv, uri: string) {
  const { cfg } = env;
  const text = (t: string, mimeType: string) => ({ contents: [{ uri, mimeType, text: t }] });
  if (uri === "grepdash://tasks") return text(renderJson(taskCatalog(), cfg.maxResultBytes), "application/json");
  const draft = /^grepdash:\/\/drafts\/([\w-]+)$/.exec(uri);
  if (draft) {
    const d = await env.drafts.get(draft[1]);
    const tool = TOOLS.find((t) => t.name === "get_draft")!;
    return text(await tool.run({ id: d.id }, env), "application/json");
  }
  const m = /^greptime:\/\/([^/]+)\/(data|schema)$/.exec(uri);
  if (!m) throw new RpcError(-32002, `Resource not found: ${uri}`);
  const table = decodeURIComponent(m[1]);
  let quoted: string;
  try {
    quoted = quoteTable(table);
  } catch (e) {
    throw new RpcError(-32602, (e as Error).message);
  }
  if (m[2] === "schema") {
    const tool = TOOLS.find((t) => t.name === "describe_table")!;
    return text(await tool.run({ table, include_samples: false }, env), "application/json");
  }
  const r = await sql(cfg.conn, `SELECT * FROM ${quoted} LIMIT 100`);
  const rec = r.outputs.find((o): o is Records => o.kind === "records");
  if (!rec) return text("", "text/csv");
  const rows = maskRows(rec.columns.map((c) => c.name), rec.rows, cfg.maskPatterns);
  return text(renderTable({ columns: rec.columns, rows }, "csv", 100, cfg.maxResultBytes), "text/csv");
}

// ---------------------------------------------------------------- dispatch

export function createServer(cfg: Config): Server {
  const env: ToolEnv = { cfg, drafts: new DraftStore(cfg.draftsDir) };

  const methods: Record<string, (params: any) => Promise<unknown>> = {
    async initialize(p) {
      const asked = typeof p?.protocolVersion === "string" ? p.protocolVersion : PROTOCOL_VERSIONS[0];
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: "grepdash", title: "GrepDash for GreptimeDB", version: app.version },
        instructions: INSTRUCTIONS + (cfg.allowWrite ? "\nWrites are allowed: confirm with the user before changing data." : "\nThis server is read-only."),
      };
    },
    async ping() {
      return {};
    },
    async "tools/list"() {
      return {
        tools: TOOLS.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.writes && !cfg.allowWrite ? `${t.description} (Refused: this server is read-only.)` : t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, ...t.annotations, ...(t.name === "execute_sql" && !cfg.allowWrite ? { readOnlyHint: true, destructiveHint: false } : {}) },
        })),
      };
    },
    async "tools/call"(p) {
      const tool = TOOLS.find((t) => t.name === p?.name);
      if (!tool) throw new RpcError(-32602, `Unknown tool: ${p?.name}`);
      const args = p.arguments && typeof p.arguments === "object" ? (p.arguments as Record<string, unknown>) : {};
      const t0 = performance.now();
      try {
        if (tool.writes && !cfg.allowWrite) throw new ToolError(`${tool.name} changes server state and is refused in read-only mode. Start the server with --allow-write true to allow it.`);
        const text = await tool.run(args, env);
        audit(cfg, tool.name, args, true, performance.now() - t0);
        return { content: [{ type: "text", text }] };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        audit(cfg, tool.name, args, false, performance.now() - t0, message);
        // Database and argument errors go back to the model as tool errors, so it can correct the call.
        return { content: [{ type: "text", text: e instanceof ToolError ? message : `Error: ${message}` }], isError: true };
      }
    },
    async "resources/list"() {
      return { resources: await listResources(env) };
    },
    async "resources/templates/list"() {
      return { resourceTemplates: RESOURCE_TEMPLATES };
    },
    async "resources/read"(p) {
      if (typeof p?.uri !== "string") throw new RpcError(-32602, "uri is required");
      try {
        return await readResource(env, p.uri);
      } catch (e) {
        if (e instanceof RpcError) throw e;
        throw new RpcError(-32603, (e as Error).message);
      }
    },
    async "prompts/list"() {
      return { prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args })) };
    },
    async "prompts/get"(p) {
      const prompt = PROMPTS.find((x) => x.name === p?.name);
      if (!prompt) throw new RpcError(-32602, `Unknown prompt: ${p?.name}`);
      const args: Record<string, string> = p.arguments ?? {};
      for (const a of prompt.arguments) if (a.required && !args[a.name]?.trim()) throw new RpcError(-32602, `Prompt ${prompt.name} needs ${a.name}`);
      return { description: prompt.description, messages: [{ role: "user", content: { type: "text", text: prompt.render(args) } }] };
    },
  };

  async function one(msg: unknown): Promise<Response | null> {
    const req = msg as Request;
    const isRequest = req && typeof req === "object" && "id" in req && req.id !== undefined;
    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return { jsonrpc: "2.0", id: isRequest ? (req.id ?? null) : null, error: { code: -32600, message: "Invalid Request" } };
    }
    // Notifications (initialized, cancelled, …) need no answer.
    if (!isRequest) return null;
    const fn = methods[req.method];
    if (!fn) return { jsonrpc: "2.0", id: req.id!, error: { code: -32601, message: `Method not found: ${req.method}` } };
    try {
      return { jsonrpc: "2.0", id: req.id!, result: await fn(req.params) };
    } catch (e) {
      const code = e instanceof RpcError ? e.code : -32603;
      return { jsonrpc: "2.0", id: req.id!, error: { code, message: (e as Error).message } };
    }
  }

  return {
    env,
    async handle(message) {
      if (Array.isArray(message)) {
        const out = (await Promise.all(message.map(one))).filter((r): r is Response => r !== null);
        return out.length ? out : null;
      }
      return one(message);
    },
  };
}

// ---------------------------------------------------------------- transports

const parseError = (): Response => ({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });

/** Newline-delimited JSON-RPC on stdin and stdout; logs go to stderr. */
async function serveStdio(server: Server) {
  const decoder = new TextDecoder();
  let buffer = "";
  const send = (r: unknown) => process.stdout.write(`${JSON.stringify(r)}\n`);
  const pending = new Set<Promise<void>>();
  const reader = Bun.stdin.stream().getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        send(parseError());
        continue;
      }
      // Requests run concurrently; each answer carries its id.
      const p: Promise<void> = server.handle(msg).then((r) => {
        if (r) send(r);
        pending.delete(p);
      });
      pending.add(p);
    }
  }
  await Promise.all(pending);
}

/** Streamable HTTP, stateless: POST /mcp takes a JSON-RPC message and answers with JSON. */
function serveHttp(server: Server, cfg: Config) {
  const s = Bun.serve({
    hostname: cfg.listenHost,
    port: cfg.listenPort,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      // A browser page on another site must not reach a local server (DNS rebinding).
      const origin = req.headers.get("origin");
      if (origin && !cfg.allowedOrigins.includes(origin)) return new Response("Origin not allowed", { status: 403 });
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      let msg: unknown;
      try {
        msg = await req.json();
      } catch {
        return Response.json(parseError(), { status: 400 });
      }
      const r = await server.handle(msg);
      return r ? Response.json(r) : new Response(null, { status: 202 });
    },
  });
  console.error(`GrepDash MCP server on http://${s.hostname}:${s.port}/mcp`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (wantsHelp(argv)) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  let cfg: Config;
  try {
    cfg = parseConfig(argv, process.env);
  } catch (e) {
    console.error(`${(e as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  console.error(
    `GrepDash MCP ${app.version}: ${cfg.conn.url} database ${cfg.conn.database}${cfg.conn.username ? ` as ${cfg.conn.username}` : ""}, ${cfg.allowWrite ? "WRITES ALLOWED" : "read-only"}, masking ${cfg.maskPatterns ? "on" : "off"}, drafts in ${cfg.draftsDir}`,
  );
  const server = createServer(cfg);
  if (cfg.transport === "http") serveHttp(server, cfg);
  else await serveStdio(server);
}
