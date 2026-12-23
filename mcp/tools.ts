// The MCP tools: GreptimeDB queries and pipelines (after greptimedb-mcp-server), GrepDash dashboards, and
// Data Tools task drafts shared with the GrepDash app's step editor.

import {
  allColumns,
  BUILTIN_PIPELINES,
  deletePipeline,
  dryRunPipeline,
  getPipeline,
  health,
  ingestLogs,
  listPipelines,
  savePipeline,
  sql,
  sqlRows,
  tables,
  type Connection,
  type Records,
} from "../src/lib/greptime";
import { dashboardToHcl, parseDashboard } from "../src/lib/dashboard";
import { importGrafana } from "../src/lib/grafana";
import {
  adaptDraft,
  aggregateFlowSql,
  aggregateParts,
  aggregatePreviewSql,
  browseSql,
  fieldsThrough,
  findStep,
  importBody,
  importPipelineName,
  importPipelineYaml,
  insertStep,
  moduleDef,
  modulesFor,
  moveStep,
  newDraft,
  removeStep,
  runImport,
  TASKS,
  anomalySql,
  retentionPlan,
  searchSql,
  ttlOf,
  updateStep,
  validateDraft,
  type Context,
  type Draft,
  type Field,
  type ModuleKind,
  type Step,
  type TaskId,
} from "../src/lib/workflow";
import type { Config } from "./config";
import type { DraftStore } from "./drafts";
import { FORMATS, renderJson, renderTable, type Format } from "./format";
import { checkFragment, checkReadOnly, DURATION, FILL, maskRows, parseTqlTime, PIPELINE_NAME, quoteTable, TABLE_NAME } from "./guard";

/** A problem the caller can fix: returned as a tool error, not a protocol error. */
export class ToolError extends Error {}

export interface ToolEnv {
  cfg: Config;
  drafts: DraftStore;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  /** Refused unless the server runs with --allow-write. */
  writes?: boolean;
  run(args: Record<string, unknown>, env: ToolEnv): Promise<string>;
}

// ---------------------------------------------------------------- arguments

type Args = Record<string, unknown>;

function str(a: Args, k: string): string;
function str(a: Args, k: string, optional: true): string | undefined;
function str(a: Args, k: string, optional?: true): string | undefined {
  const v = a[k];
  if (v == null || v === "") {
    if (optional) return undefined;
    throw new ToolError(`${k} is required`);
  }
  if (typeof v !== "string") throw new ToolError(`${k} must be a string`);
  return v;
}

function num(a: Args, k: string, def: number, min: number, max: number): number {
  const v = a[k] ?? def;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new ToolError(`${k} must be a number`);
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function bool(a: Args, k: string, def: boolean): boolean {
  const v = a[k];
  if (v == null) return def;
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "false") return v === "true";
  throw new ToolError(`${k} must be true or false`);
}

function format(a: Args, def: Format): Format {
  const f = (a.format ?? def) as Format;
  if (!FORMATS.includes(f)) throw new ToolError(`format must be one of ${FORMATS.join(", ")}`);
  return f;
}

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const S = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const FORMAT_PROP = { type: "string", enum: FORMATS, description: "Output format (default csv)" };
const LIMIT_PROP = { type: "integer", minimum: 1, maximum: 10000, description: "Most rows to return, 1 to 10000 (default 1000)" };

// ---------------------------------------------------------------- shared helpers

function gate(cfg: Config, statement: string): void {
  if (cfg.allowWrite) return;
  const v = checkReadOnly(statement);
  if (!v.ok) throw new ToolError(`Dangerous operation blocked: ${v.reason}. This server is read-only; start it with --allow-write true to change data.`);
}

function requireWrite(cfg: Config, what: string): void {
  if (!cfg.allowWrite) throw new ToolError(`${what} changes server state and is refused in read-only mode. Start the server with --allow-write true to allow it.`);
}

const masked = (cfg: Config, r: Records): Records => ({ ...r, rows: maskRows(r.columns.map((c) => c.name), r.rows, cfg.maskPatterns) });

/** Every output of a SQL text, rendered in turn. */
async function runSql(cfg: Config, statement: string, fmt: Format, limit: number, conn: Connection = cfg.conn): Promise<string> {
  const r = await sql(conn, statement);
  if (!r.outputs.length) return "Query returned no results";
  const parts = r.outputs.map((o) => {
    if (o.kind === "affected") return `Query executed successfully. Rows affected: ${o.affected}`;
    if (!o.rows.length && !o.columns.length) return "Query returned no results";
    const m = masked(cfg, o);
    return renderTable({ columns: m.columns, rows: m.rows, matched: o.total, executionMs: r.executionMs }, fmt, limit, Math.floor(cfg.maxResultBytes / r.outputs.length));
  });
  return parts.join("\n\n");
}

const recordsOf = (o: { outputs: { kind: string }[] }) => o.outputs.find((x): x is Records => x.kind === "records");

function rowsAsObjects(r: Records | undefined, cfg: Config, max: number): Record<string, unknown>[] {
  if (!r) return [];
  const m = masked(cfg, r);
  return m.rows.slice(0, max).map((row) => Object.fromEntries(m.columns.map((c, i) => [c.name, row[i] ?? null])));
}

// ---------------------------------------------------------------- GreptimeDB

const executeSql: Tool = {
  name: "execute_sql",
  title: "Run SQL",
  description:
    "Run SQL against GreptimeDB (GreptimeDB SQL dialect, MySQL-compatible functions; quote identifiers with double quotes). Several statements may be separated by ';'. In read-only mode only SELECT, WITH, SHOW, DESC, EXPLAIN and TQL run. Sensitive-looking columns are masked. Add a LIMIT to large queries.",
  inputSchema: schema({ query: S("The SQL to run"), format: FORMAT_PROP, limit: LIMIT_PROP }, ["query"]),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const q = str(a, "query");
    gate(cfg, q);
    return runSql(cfg, q, format(a, "csv"), num(a, "limit", 1000, 1, 10000));
  },
};

const executeTql: Tool = {
  name: "execute_tql",
  title: "Run PromQL (TQL)",
  description:
    "Evaluate a PromQL expression over a time range with GreptimeDB's TQL EVAL. Times take RFC 3339, Unix seconds, `now` or `now-<duration>` (e.g. now-1h). Metric-engine tables are metrics; other tables read as `table{__field__=\"column\"}`.",
  inputSchema: schema(
    {
      query: S("PromQL expression, e.g. rate(http_requests_total[5m])"),
      start: S("Range start, e.g. now-1h"),
      end: S("Range end, e.g. now"),
      step: S("Resolution step, e.g. 30s or 1m"),
      lookback: S("Lookback delta, e.g. 5m (optional)"),
      format: { ...FORMAT_PROP, description: "Output format (default json)" },
      limit: LIMIT_PROP,
    },
    ["query", "start", "end", "step"],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const q = str(a, "query");
    const step = str(a, "step");
    const lookback = str(a, "lookback", true);
    if (!DURATION.test(step)) throw new ToolError("step must be a duration like 15s, 1m or 1h");
    if (lookback && !DURATION.test(lookback)) throw new ToolError("lookback must be a duration like 5m");
    let start: number;
    let end: number;
    try {
      start = parseTqlTime(str(a, "start"));
      end = parseTqlTime(str(a, "end"));
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    if (end < start) throw new ToolError("end is before start");
    const statement = `TQL EVAL (${start}, ${end}, '${step}'${lookback ? `, '${lookback}'` : ""}) ${q}`;
    // Even with writes allowed, a PromQL argument holds one expression.
    const v = checkReadOnly(statement);
    if (!v.ok) throw new ToolError(`query must be a single PromQL expression (${v.reason})`);
    return runSql(cfg, statement, format(a, "json"), num(a, "limit", 1000, 1, 10000));
  },
};

const queryRange: Tool = {
  name: "query_range",
  title: "Range query",
  description:
    "Run a GreptimeDB range query: SELECT <select> FROM <table> [WHERE <where>] ALIGN '<align>' [BY (<by>)] [FILL <fill>] [ORDER BY <order_by>]. In `select`, aggregate with RANGE, e.g. `ts, host, avg(cpu) RANGE '5m'`.",
  inputSchema: schema(
    {
      table: S("Table name, optionally schema-qualified"),
      select: S("Select list with RANGE aggregates, e.g. ts, host, avg(cpu) RANGE '5m'"),
      align: S("Alignment interval, e.g. 1m"),
      by: S("Grouping columns, e.g. host (optional)"),
      where: S("Filter, e.g. ts > now() - INTERVAL '1 hour' (optional)"),
      fill: S("NULL, PREV, LINEAR or a number (optional)"),
      order_by: S("Ordering, e.g. ts DESC (optional)"),
      format: FORMAT_PROP,
      limit: LIMIT_PROP,
    },
    ["table", "select", "align"],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const table = str(a, "table");
    const align = str(a, "align");
    const fill = str(a, "fill", true);
    if (!TABLE_NAME.test(table)) throw new ToolError("table must be a plain table name, optionally schema-qualified");
    if (!DURATION.test(align)) throw new ToolError("align must be a duration like 1m");
    if (fill && !FILL.test(fill)) throw new ToolError("fill must be NULL, PREV, LINEAR or a number");
    const parts: Record<string, string | undefined> = { select: str(a, "select"), where: str(a, "where", true), by: str(a, "by", true), order_by: str(a, "order_by", true) };
    try {
      for (const [k, v] of Object.entries(parts)) if (v) checkFragment(k, v);
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    const limit = num(a, "limit", 1000, 1, 10000);
    const statement = [
      `SELECT ${parts.select} FROM ${quoteTable(table)}`,
      parts.where && `WHERE ${parts.where}`,
      `ALIGN '${align}'`,
      parts.by && `BY (${parts.by})`,
      fill && `FILL ${fill}`,
      parts.order_by && `ORDER BY ${parts.order_by}`,
      `LIMIT ${limit + 1}`,
    ]
      .filter(Boolean)
      .join(" ");
    const v = checkReadOnly(statement);
    if (!v.ok) throw new ToolError(`Dangerous operation blocked: ${v.reason}`);
    return runSql(cfg, statement, format(a, "csv"), limit);
  },
};

const describeTable: Tool = {
  name: "describe_table",
  title: "Describe a table",
  description: "A table's columns with their GreptimeDB semantic types (TIMESTAMP time index, TAG primary keys, FIELD values), its CREATE TABLE statement and its latest rows.",
  inputSchema: schema(
    {
      table: S("Table name, optionally schema-qualified (db.table)"),
      include_samples: { type: "boolean", description: "Include the latest rows (default true)" },
      sample_limit: { type: "integer", minimum: 0, maximum: 20, description: "Sample rows, 0 to 20 (default 5)" },
    },
    ["table"],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const table = str(a, "table");
    let quoted: string;
    try {
      quoted = quoteTable(table);
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    const desc = await sqlRows(cfg.conn, `DESC TABLE ${quoted}`);
    const columns = desc.map((r) => ({
      name: String(r.Column ?? ""),
      data_type: String(r.Type ?? ""),
      semantic_type: String(r["Semantic Type"] ?? r.Semantic_type ?? ""),
      nullable: String(r.Null ?? "").toUpperCase() === "YES",
      default: r.Default == null || r.Default === "" ? undefined : String(r.Default),
    }));
    const timeIndex = columns.find((c) => c.semantic_type.toUpperCase() === "TIMESTAMP")?.name ?? null;
    const out: Record<string, unknown> = {
      table,
      columns,
      time_index: timeIndex,
      primary_keys: columns.filter((c) => c.semantic_type.toUpperCase() === "TAG").map((c) => c.name),
    };
    const ddl = await sqlRows(cfg.conn, `SHOW CREATE TABLE ${quoted}`).catch(() => []);
    if (ddl[0]) out.create_table = String(ddl[0]["Create Table"] ?? Object.values(ddl[0])[1] ?? "");
    const n = num(a, "sample_limit", 5, 0, 20);
    if (bool(a, "include_samples", true) && n > 0) {
      const q = `SELECT * FROM ${quoted}${timeIndex ? ` ORDER BY "${timeIndex.replace(/"/g, '""')}" DESC` : ""} LIMIT ${n}`;
      out.samples = { order: timeIndex ? "latest by time index" : "first rows", rows: rowsAsObjects(recordsOf(await sql(cfg.conn, q)), cfg, n) };
    }
    return renderJson(out, cfg.maxResultBytes);
  },
};

const explainQuery: Tool = {
  name: "explain_query",
  title: "Explain a query",
  description: "Show the plan of a SQL or TQL query. With analyze, the query runs and the plan carries real row counts and timings.",
  inputSchema: schema(
    { query: S("SQL, or TQL EVAL (...) <PromQL>"), analyze: { type: "boolean", description: "Run it and report execution metrics (default false)" }, verbose: { type: "boolean", description: "More detail (default false)" } },
    ["query"],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const q = str(a, "query").trim().replace(/;\s*$/, "");
    gate(cfg, q);
    const analyze = bool(a, "analyze", false);
    const verbose = bool(a, "verbose", false);
    const tql = /^TQL\s+(EVAL|EVALUATE)\b/i;
    const statement = tql.test(q)
      ? q.replace(tql, `TQL ${analyze ? "ANALYZE" : "EXPLAIN"}${analyze && verbose ? " VERBOSE" : ""}`)
      : `EXPLAIN ${analyze ? "ANALYZE " : ""}${verbose ? "VERBOSE " : ""}${q}`;
    gate(cfg, statement);
    const r = recordsOf(await sql(cfg.conn, statement));
    if (!r) return "No plan returned";
    const pi = r.columns.findIndex((c) => /plan$/i.test(c.name) && c.name.toLowerCase() !== "plan_type");
    if (pi < 0) return renderTable({ columns: r.columns, rows: r.rows }, "markdown", 1000, cfg.maxResultBytes);
    const ti = r.columns.findIndex((c) => /type|stage/i.test(c.name));
    return r.rows.map((row) => `${ti >= 0 ? `## ${row[ti]}\n` : ""}${String(row[pi] ?? "")}`).join("\n\n");
  },
};

const healthCheck: Tool = {
  name: "health_check",
  title: "Check the connection",
  description: "Whether GreptimeDB answers, its version, and this server's mode.",
  inputSchema: schema({}),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async run(_a, { cfg }) {
    const t0 = performance.now();
    const base = { url: cfg.conn.url, database: cfg.conn.database, read_only: !cfg.allowWrite, masking: cfg.maskPatterns != null };
    try {
      const version = await health(cfg.conn);
      return renderJson({ status: "healthy", version, ...base, response_time_ms: Math.round(performance.now() - t0) }, cfg.maxResultBytes);
    } catch (e) {
      return renderJson({ status: "unhealthy", error: (e as Error).message, ...base }, cfg.maxResultBytes);
    }
  },
};

// ---------------------------------------------------------------- pipelines

const listPipelinesTool: Tool = {
  name: "list_pipelines",
  title: "List pipelines",
  description: "GreptimeDB log pipelines with their latest versions. With a name, that pipeline's YAML.",
  inputSchema: schema({ name: S("A pipeline to show in full (optional)") }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const name = str(a, "name", true);
    if (name) {
      if (BUILTIN_PIPELINES.includes(name)) return `${name} is built into GreptimeDB and has no stored YAML.`;
      const p = await getPipeline(cfg.conn, name);
      return `# ${p.name}, version ${p.version}\n${p.content ?? ""}`;
    }
    const ps = await listPipelines(cfg.conn);
    const lines = ps.map((p) => `| ${p.name} | ${p.version} |`);
    return [`Built in: ${BUILTIN_PIPELINES.join(", ")}`, "", ps.length ? ["| name | version |", "| --- | --- |", ...lines].join("\n") : "No custom pipelines."].join("\n");
  },
};

const DATA_TYPES = ["application/json", "application/x-ndjson", "text/plain"];

const dryrunPipeline: Tool = {
  name: "dryrun_pipeline",
  title: "Dry-run a pipeline",
  description: "Run a pipeline over sample data and show the rows it would write. Nothing is written. Give the YAML in `pipeline` or a stored pipeline's `pipeline_name`.",
  inputSchema: schema({
    data: S("Sample data: a JSON array, NDJSON or plain-text lines"),
    pipeline: S("Pipeline YAML"),
    pipeline_name: S("A stored pipeline's name"),
    data_type: { type: "string", enum: DATA_TYPES, description: "Content type of data (default application/json)" },
  }, ["data"]),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const data = str(a, "data");
    const yamlArg = str(a, "pipeline", true);
    const name = str(a, "pipeline_name", true);
    if (!!yamlArg === !!name) throw new ToolError("Give exactly one of pipeline and pipeline_name");
    const dataType = (a.data_type as string | undefined) ?? "application/json";
    if (!DATA_TYPES.includes(dataType)) throw new ToolError(`data_type must be one of ${DATA_TYPES.join(", ")}`);
    let yaml = yamlArg;
    if (name) {
      if (BUILTIN_PIPELINES.includes(name)) throw new ToolError(`${name} is built in and has no stored YAML to dry-run; pass a pipeline's YAML instead`);
      yaml = (await getPipeline(cfg.conn, name)).content ?? "";
    }
    const r = await dryRunPipeline(cfg.conn, yaml!, data, dataType);
    const rows = maskRows(r.schema.map((c) => c.name), r.rows, cfg.maskPatterns);
    return renderTable({ columns: r.schema.map((c) => ({ name: c.name, data_type: `${c.data_type} ${c.column_type}`.trim() })), rows }, "markdown", 1000, cfg.maxResultBytes) + "\n\n[dry run: nothing was written]";
  },
};

const createPipeline: Tool = {
  name: "create_pipeline",
  title: "Save a pipeline",
  description: "Save pipeline YAML under a name, as a new version. Requires --allow-write. Dry-run it first.",
  inputSchema: schema({ name: S("Pipeline name: letters, digits and _"), pipeline: S("Pipeline YAML") }, ["name", "pipeline"]),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  writes: true,
  async run(a, { cfg }) {
    const name = str(a, "name");
    if (!PIPELINE_NAME.test(name)) throw new ToolError("name must start with a letter or _ and hold only letters, digits and _");
    if (BUILTIN_PIPELINES.includes(name) || name.startsWith("greptime_")) throw new ToolError("Names starting with greptime_ are reserved");
    await savePipeline(cfg.conn, name, str(a, "pipeline"));
    const p = await getPipeline(cfg.conn, name).catch(() => null);
    return `Saved pipeline ${name}${p ? `, version ${p.version}` : ""}.`;
  },
};

const deletePipelineTool: Tool = {
  name: "delete_pipeline",
  title: "Delete a pipeline version",
  description: "Delete one version of a pipeline (list_pipelines shows versions). Requires --allow-write.",
  inputSchema: schema({ name: S("Pipeline name"), version: S("Version, e.g. 2026-12-01 10:00:00.123456789") }, ["name", "version"]),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  writes: true,
  async run(a, { cfg }) {
    const name = str(a, "name");
    if (!PIPELINE_NAME.test(name)) throw new ToolError("Invalid pipeline name");
    await deletePipeline(cfg.conn, name, str(a, "version"));
    return `Deleted version ${str(a, "version")} of pipeline ${name}.`;
  },
};

// ---------------------------------------------------------------- dashboards

const validateDashboard: Tool = {
  name: "validate_dashboard",
  title: "Check a GrepDash dashboard",
  description:
    "Parse a GrepDash dashboard written in HCL and list its problems by line, with an outline of its variables, rows and panels. Paste a valid dashboard into GrepDash's Dashboards page. The dashboard_format prompt describes the format.",
  inputSchema: schema({ hcl: S("The dashboard HCL") }, ["hcl"]),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    const r = parseDashboard(str(a, "hcl"));
    const d = r.dashboard;
    return renderJson(
      {
        valid: !!d && r.errors.length === 0,
        errors: r.errors,
        warnings: r.warnings,
        outline: d && {
          id: d.id,
          title: d.title,
          time_range: d.timeRange,
          refresh: d.refresh,
          variables: d.variables.map((v) => v.name),
          rows: d.rows.map((row) => ({ title: row.title, panels: row.panels.map((p) => ({ id: p.id, title: p.title, type: p.type, width: p.width, queries: p.queries.length })) })),
        },
      },
      cfg.maxResultBytes,
    );
  },
};

const importGrafanaTool: Tool = {
  name: "import_grafana_dashboard",
  title: "Convert a Grafana dashboard",
  description: "Turn a Grafana dashboard's JSON model into GrepDash dashboard HCL, with notes on what could not be carried over.",
  inputSchema: schema({ json: S("Grafana dashboard JSON") }, ["json"]),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async run(a, { cfg }) {
    let r;
    try {
      r = importGrafana(str(a, "json"));
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    return `${dashboardToHcl(r.dashboard)}\n# Panels converted: ${r.panels.converted}, skipped: ${r.panels.skipped}\n${r.notes.map((n) => `# Note: ${n}`).join("\n")}`.slice(0, cfg.maxResultBytes);
  },
};

// ---------------------------------------------------------------- task drafts

const TASK_IDS = TASKS.map((t) => t.id);

/** Tables and columns of a database, for checking and adapting draft steps. */
async function schemaContext(conn: Connection): Promise<Context> {
  const [ts, cols] = await Promise.allSettled([tables(conn, conn.database), allColumns(conn, conn.database)]);
  const names = ts.status === "fulfilled" ? ts.value.map((t) => t.name) : undefined;
  const m = new Map<string, Field[]>();
  if (cols.status === "fulfilled") for (const [t, cs] of cols.value) m.set(t, cs.map((x) => ({ name: x.name, type: x.type, semantic: (x.semantic.toUpperCase() || undefined) as Field["semantic"] })));
  return { tables: () => names, columns: (t) => (cols.status === "fulfilled" ? m.get(t) : undefined) };
}

const draftConn = (cfg: Config, d: Draft): Connection => ({ ...cfg.conn, database: d.connection.database });

/** A draft as an assistant reads it: steps with their titles and summaries, what comes out, and its problems. */
export function describeDraft(d: Draft, ctx: Context) {
  const through = fieldsThrough(d, ctx);
  return {
    id: d.id,
    revision: d.revision,
    task: d.task,
    database: d.connection.database,
    steps: d.steps.map((s, i) => {
      const def = moduleDef(s.module);
      return { id: s.id, module: s.module, title: def.title, summary: def.summary(s.settings as never), settings: s.settings, input_fields: through[i].map((f) => f.name) };
    }),
    output_fields: through[through.length - 1],
    issues: validateDraft(d, ctx),
  };
}

/** A server's address without a user or password written into it: drafts hold no credentials. */
function addressOf(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

const listTaskTemplates: Tool = {
  name: "list_task_templates",
  title: "List task templates",
  description: "GrepDash Data Tools task templates and the modules each can use: what a step does, its default settings, whether it is required and where it must go.",
  inputSchema: schema({}),
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async run(_a, { cfg }) {
    return renderJson(taskCatalog(), cfg.maxResultBytes);
  },
};

export function taskCatalog() {
  return TASKS.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description,
    template_steps: t.modules,
    modules: modulesFor(t.id).map((m) => ({ kind: m.kind, title: m.title, description: m.description, position: m.position, required: !!m.required, defaults: m.defaults() })),
  }));
}

const createDraft: Tool = {
  name: "create_draft",
  title: "Start a task draft",
  description:
    "Create a GrepDash task draft from a template: import-logs (map JSON log records into a table), aggregate (bucket a metric by time window, optionally as a continuous Flow), browse (filter a table), anomalies (score values with anomaly_score_* window functions and list the outliers), search-logs (find log lines by words with matches_term or LIKE, plus tag filters) or retention (read and change a table or database TTL). For import-logs, pass the records as `sample`; fields, types and the timestamp are inferred. Returns the draft with its id, revision, steps and problems.",
  inputSchema: schema(
    {
      task: { type: "string", enum: TASK_IDS },
      database: S("Database the draft runs in (default: the server's)"),
      sample: S("import-logs only: JSON records as NDJSON or a JSON array"),
    },
    ["task"],
  ),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  async run(a, { cfg, drafts }) {
    const task = str(a, "task") as TaskId;
    if (!TASK_IDS.includes(task)) throw new ToolError(`task must be one of ${TASK_IDS.join(", ")}`);
    const conn = { ...cfg.conn, database: str(a, "database", true) ?? cfg.conn.database };
    const ctx = await schemaContext(conn);
    let d = newDraft(task, { profile: "mcp", database: conn.database, url: addressOf(conn.url) });
    const sample = str(a, "sample", true);
    if (sample) {
      const src = findStep(d, "source");
      if (!src) throw new ToolError("sample applies to import-logs drafts");
      d = updateStep(d, src.id, { text: sample, format: sample.trimStart().startsWith("[") ? "json" : "ndjson" }, ctx);
    }
    d = { ...adaptDraft(d, ctx), revision: 1 };
    await drafts.put(d);
    return renderJson(describeDraft(d, ctx), cfg.maxResultBytes);
  },
};

const getDraft: Tool = {
  name: "get_draft",
  title: "Read a task draft",
  description: "A draft's steps, settings, output fields and problems, at its current revision.",
  inputSchema: schema({ id: S("Draft id") }, ["id"]),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg, drafts }) {
    const d = await drafts.get(str(a, "id"));
    return renderJson(describeDraft(d, await schemaContext(draftConn(cfg, d))), cfg.maxResultBytes);
  },
};

const listDrafts: Tool = {
  name: "list_drafts",
  title: "List task drafts",
  description: "Task drafts kept by this server, with their task, revision and step count.",
  inputSchema: schema({}),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(_a, { cfg, drafts }) {
    const ds = await drafts.list();
    return renderJson(
      ds.map((d) => ({ id: d.id, task: d.task, revision: d.revision, database: d.connection.database, steps: d.steps.map((s) => s.module) })),
      cfg.maxResultBytes,
    );
  },
};

/** Settings an edit may set: keys the module has, values of the same JSON kind as its defaults. */
function checkSettings(kind: ModuleKind, patch: unknown): Record<string, unknown> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ToolError("settings must be an object");
  const defaults = moduleDef(kind).defaults() as Record<string, unknown>;
  const kindOf = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in defaults) && !(kind === "group_by" && k === "picked")) throw new ToolError(`${moduleDef(kind).title} has no setting ${k}; it has ${Object.keys(defaults).join(", ")}`);
    if (k in defaults && kindOf(v) !== kindOf(defaults[k])) throw new ToolError(`${kind}.${k} must be ${kindOf(defaults[k])}, not ${kindOf(v)}`);
  }
  return patch as Record<string, unknown>;
}

const updateDraft: Tool = {
  name: "update_draft",
  title: "Edit a task draft",
  description:
    "Apply edits to a draft, in order, at the revision you read. A stale revision is refused with the current one, so re-read and reapply. All edits apply or none do. Ops: set (merge `settings` into a step), insert (add `module` before index `index`), move (move `step` to index `to`), remove (drop an optional `step`). `step` is a step id or a module kind. A move or insert that would put a step before a field it needs is refused.",
  inputSchema: schema(
    {
      id: S("Draft id"),
      revision: { type: "integer", description: "The revision you read" },
      edits: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["set", "insert", "move", "remove"] },
            step: S("Step id or module kind (set, move, remove)"),
            settings: { type: "object", description: "Settings to merge (set)" },
            module: S("Module kind to insert (insert)"),
            index: { type: "integer", description: "Insert before this step index (insert)" },
            to: { type: "integer", description: "Target index (move)" },
          },
          required: ["op"],
        },
      },
    },
    ["id", "revision", "edits"],
  ),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  async run(a, { cfg, drafts }) {
    const base = await drafts.get(str(a, "id"));
    const revision = num(a, "revision", NaN, -Infinity, Infinity);
    if (revision !== base.revision) throw new ToolError(`Draft ${base.id} is at revision ${base.revision}, not ${revision}; read it again with get_draft and reapply your edits.`);
    const edits = a.edits;
    if (!Array.isArray(edits) || !edits.length) throw new ToolError("edits must be a non-empty array");
    const ctx = await schemaContext(draftConn(cfg, base));
    let d = base;
    const stepOf = (ref: unknown): Step => {
      if (typeof ref !== "string") throw new ToolError("step is required");
      const s = d.steps.find((x) => x.id === ref) ?? d.steps.find((x) => x.module === ref);
      if (!s) throw new ToolError(`No step ${ref}; the draft has ${d.steps.map((x) => `${x.id} (${x.module})`).join(", ")}`);
      return s;
    };
    edits.forEach((e: Record<string, unknown>, i) => {
      const at = `edit ${i + 1}`;
      try {
        if (e.op === "set") {
          const s = stepOf(e.step);
          d = updateStep(d, s.id, checkSettings(s.module, e.settings) as never, ctx);
          return;
        }
        let r;
        if (e.op === "insert") {
          if (typeof e.module !== "string" || !moduleDef(e.module as ModuleKind)) throw new ToolError("module must be a module kind; list_task_templates lists them");
          if (typeof e.index !== "number") throw new ToolError("index is required");
          r = insertStep(d, e.module as ModuleKind, e.index, ctx);
        } else if (e.op === "move") {
          if (typeof e.to !== "number") throw new ToolError("to is required");
          r = moveStep(d, stepOf(e.step).id, e.to, ctx);
        } else if (e.op === "remove") r = removeStep(d, stepOf(e.step).id, ctx);
        else throw new ToolError("op must be set, insert, move or remove");
        if (!r.ok) throw new ToolError(r.message);
        d = r.draft;
      } catch (err) {
        throw new ToolError(`${at}: ${(err as Error).message} Nothing was saved.`);
      }
    });
    d = { ...d, revision: base.revision + 1 };
    try {
      await drafts.put(d, base.revision);
    } catch (err) {
      throw new ToolError((err as Error).message);
    }
    return renderJson(describeDraft(d, ctx), cfg.maxResultBytes);
  },
};

const previewDraft: Tool = {
  name: "preview_draft",
  title: "Preview a task draft",
  description:
    "Run a draft without writing anything. import-logs: maps the sample locally (each failing record and field named), then runs GreptimeDB's pipeline dry run. aggregate: runs the bounded preview query over the lookback period. browse, anomalies, search-logs: run their query. retention: reads the current TTL (SHOW CREATE) and returns the ALTER statement without running it. Returns rows or problems with the draft id and revision.",
  inputSchema: schema({ id: S("Draft id"), rows: { type: "integer", minimum: 1, maximum: 200, description: "Most rows to show (default 20)" } }, ["id"]),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(a, { cfg, drafts }) {
    const d = await drafts.get(str(a, "id"));
    const conn = draftConn(cfg, d);
    const ctx = await schemaContext(conn);
    const max = num(a, "rows", 20, 1, 200);
    const issues = validateDraft(d, ctx);
    const out: Record<string, unknown> = { draft_id: d.id, revision: d.revision, task: d.task, wrote: 0 };
    if (d.task === "import-logs") {
      const run = runImport(d);
      const mappedCols = Object.keys(run.rows[0] ?? {});
      out.mapped = { rows: maskRows(mappedCols, run.rows.slice(0, max).map((r) => mappedCols.map((c) => r[c])), cfg.maskPatterns).map((r) => Object.fromEntries(mappedCols.map((c, i) => [c, r[i]]))), issues: run.issues };
      out.pipeline = { name: importPipelineName(findStep(d, "target")!.settings), yaml: importPipelineYaml(d) };
      if (issues.length || run.issues.length) out.dry_run = { skipped: "Fix the issues first" };
      else {
        try {
          const r = await dryRunPipeline(conn, importPipelineYaml(d), importBody(d), "application/x-ndjson");
          const names = r.schema.map((c) => c.name);
          out.dry_run = {
            columns: r.schema.map((c) => ({ name: c.name, type: c.data_type, semantic: c.column_type })),
            rows: maskRows(names, r.rows.slice(0, max), cfg.maskPatterns).map((row) => Object.fromEntries(names.map((n, i) => [n, row[i] ?? null]))),
          };
        } catch (e) {
          out.dry_run = { error: (e as Error).message };
        }
      }
    } else if (d.task === "retention") {
      const plan = retentionPlan(d);
      out.change_sql = plan.changeSql;
      out.current_sql = plan.currentSql;
      if (issues.length) out.current = { skipped: "Fix the issues first" };
      else {
        gate(cfg, plan.currentSql);
        try {
          const r = recordsOf(await sql(conn, plan.currentSql));
          const text = (r?.rows ?? []).flat().filter((v): v is string => typeof v === "string").join("\n");
          out.current = { ttl: ttlOf(text), note: ttlOf(text) === null ? "No TTL of its own" : undefined };
        } catch (e) {
          out.current = { error: (e as Error).message };
        }
      }
    } else {
      const statement = d.task === "aggregate" ? aggregatePreviewSql(d, max) : d.task === "anomalies" ? anomalySql(d) : d.task === "search-logs" ? searchSql(d, ctx) : browseSql(d, ctx);
      out.sql = statement;
      if (issues.length) out.result = { skipped: "Fix the issues first" };
      else {
        gate(cfg, statement);
        try {
          const r = recordsOf(await sql(conn, statement));
          out.result = { rows: rowsAsObjects(r, cfg, max), total: r?.total ?? 0 };
        } catch (e) {
          out.result = { error: (e as Error).message };
        }
      }
      if (d.task === "aggregate") out.flow_sql = aggregateFlowSql(d);
    }
    out.issues = issues;
    return renderJson(out, cfg.maxResultBytes);
  },
};

const applyDraft: Tool = {
  name: "apply_draft",
  title: "Apply a task draft",
  description:
    "Carry out a previewed draft at the revision you previewed. import-logs: saves the generated pipeline (when it changed) and writes the sample records into the target table, once. aggregate: creates the continuous Flow that keeps the result table up to date. Requires --allow-write. Browse, anomalies and search-logs drafts have nothing to apply; retention is applied only in GrepDash, where the user confirms the deletion.",
  inputSchema: schema({ id: S("Draft id"), revision: { type: "integer", description: "The revision you previewed" } }, ["id", "revision"]),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  writes: true,
  async run(a, { cfg, drafts }) {
    const d = await drafts.get(str(a, "id"));
    const revision = num(a, "revision", NaN, -Infinity, Infinity);
    if (revision !== d.revision) throw new ToolError(`Draft ${d.id} is at revision ${d.revision}, not ${revision}; preview it again before applying.`);
    const conn = draftConn(cfg, d);
    const issues = validateDraft(d, await schemaContext(conn));
    if (issues.length) throw new ToolError(`The draft has problems: ${issues.map((i) => i.message).join("; ")}`);
    if (d.task === "import-logs") {
      if (d.lastWrittenRevision === d.revision) throw new ToolError(`Revision ${d.revision} of draft ${d.id} has already been written. Writing it again would duplicate its records; change the draft first if that is wanted.`);
      const run = runImport(d);
      if (run.issues.length) throw new ToolError(`Some records fail to map: ${run.issues.slice(0, 5).map((i) => `record ${i.record}: ${i.message}`).join("; ")}`);
      const t = findStep(d, "target")!.settings;
      const name = importPipelineName(t);
      const yaml = importPipelineYaml(d);
      const existing = await getPipeline(conn, name).catch(() => null);
      if (existing?.content !== yaml) await savePipeline(conn, name, yaml);
      const rows = await ingestLogs(conn, t.table.trim(), name, importBody(d), "application/x-ndjson");
      // GrepDash and later calls then know this revision is in the table.
      const marked = await drafts.get(d.id).then((now) => drafts.put({ ...now, lastWrittenRevision: d.revision }, now.revision)).then(() => true, () => false);
      return `Wrote ${rows} rows to ${conn.database}.${t.table.trim()} through pipeline ${name} (draft ${d.id}, revision ${d.revision}).${marked ? "" : " The draft could not be marked as written: do not apply this revision again."}`;
    }
    if (d.task === "aggregate") {
      const p = aggregateParts(d);
      await sql(conn, aggregateFlowSql(d));
      return `Created Flow ${p.flow}, which keeps ${p.sink} up to date (draft ${d.id}, revision ${d.revision}).`;
    }
    if (d.task === "retention") throw new ToolError(`Retention changes delete data, so they are applied in GrepDash, where the user confirms them. The statement is: ${retentionPlan(d).changeSql}`);
    throw new ToolError(`${d.task} drafts have nothing to apply; preview_draft shows the rows and the SQL to continue with.`);
  },
};

export const TOOLS: Tool[] = [
  executeSql,
  executeTql,
  queryRange,
  describeTable,
  explainQuery,
  healthCheck,
  listPipelinesTool,
  dryrunPipeline,
  createPipeline,
  deletePipelineTool,
  validateDashboard,
  importGrafanaTool,
  listTaskTemplates,
  createDraft,
  getDraft,
  listDrafts,
  updateDraft,
  previewDraft,
  applyDraft,
];
