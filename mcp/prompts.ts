// Prompt templates: starting points for common GreptimeDB and GrepDash work.

export interface Prompt {
  name: string;
  title: string;
  description: string;
  arguments: { name: string; description: string; required?: boolean }[];
  render(args: Record<string, string>): string;
}

const DASHBOARD_FORMAT = `A GrepDash dashboard is HCL:

dashboard "service-overview" {
  title      = "Service overview"
  time_range = "1h"            # 5m 15m 30m 1h 3h 6h 12h 24h 2d 7d 30d
  refresh    = "30s"           # off 5s 10s 30s 1m

  variable "host" {
    query = "SELECT DISTINCT host FROM host_stats ORDER BY host"   # or values = [...], or promql = "label_values(up, host)"
    multi = true
    all   = true
  }

  row "Golden signals" {
    panel "p99" {
      title      = "p99 latency"
      type       = "stat"        # timeseries stat table logs bar text
      width      = 6             # of 24 columns
      height     = 4             # rows of 30 points
      unit       = "ms"
      thresholds = [{ value = 250, color = "#e34948" }]
      promql     = "max(http_latency_ms{__field__=\\"p99\\", host=~\\"$host\\"})"
    }

    panel "cpu" {
      type = "timeseries"
      sql  = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, greptime_timestamp) AS t, host, avg(cpu) AS cpu
        FROM host_stats
        WHERE $__timeFilter(greptime_timestamp) AND host = '$host'
        GROUP BY 1, 2 ORDER BY 1
      SQL
    }
  }
}

- Several queries in one panel: repeat query { promql = "…"  legend = "{{label}}" } blocks.
- Panel attributes: title, type, width, height, description, unit, decimals, min, max, stacked, thresholds, content (text panels).
- SQL macros: $__timeFilter(col), $__timeFrom(), $__timeTo(), $__timeGroup(col, $__interval), $__interval. PromQL macros: $__interval, $__rate_interval, $__range.
- Variables read $name, \${name} or [[name]]. Formats: \${host:regex}, \${host:sqlstring}, \${host:csv}, \${host:pipe}, \${host:json}, \${host:text}, \${host:raw}.
- Tables that are not metric-engine tables read in PromQL as table{__field__="column"}.`;

const opt = (v: string | undefined, text: (v: string) => string) => (v?.trim() ? text(v.trim()) : "");

export const PROMPTS: Prompt[] = [
  {
    name: "explore_database",
    title: "Explore the database",
    description: "Survey what a GreptimeDB holds: metrics, logs, traces, and how they connect.",
    arguments: [{ name: "focus", description: "What you are looking for (optional)" }],
    render: (a) =>
      `Survey this GreptimeDB database.${opt(a.focus, (f) => ` I'm especially interested in: ${f}.`)}

1. Run health_check, then execute_sql with SHOW TABLES.
2. describe_table the tables that look most relevant. Note each one's time index, tags (primary keys) and fields.
3. Group the tables into metrics, logs and traces (opentelemetry_traces holds OTLP spans). Point out columns that link them, such as trace_id, service or host.
4. Summarize what is there, how fresh it is (the latest time index value), and three questions the data can answer, each with the query that answers it.

Use LIMIT on every exploratory query.`,
  },
  {
    name: "investigate_logs",
    title: "Investigate logs",
    description: "Find what explains a symptom in a logs table, and follow it to traces.",
    arguments: [
      { name: "table", description: "Logs table", required: true },
      { name: "symptom", description: "What went wrong, e.g. checkout errors since 10:00", required: true },
    ],
    render: (a) =>
      `Investigate "${a.symptom}" in the logs table ${a.table}.

1. describe_table ${a.table} to find its time, level, message, service and trace columns. level, service and message are SQL keywords in GreptimeDB, so quote them with double quotes.
2. Count rows by level over time with date_bin to see when the symptom started.
3. Read representative error lines around that time, grouped by service and message pattern.
4. If the rows have trace ids, look them up in opentelemetry_traces and find the slow or failing spans.
5. Report the likely cause, the evidence (with the queries that show it), and what to check next.`,
  },
  {
    name: "build_dashboard",
    title: "Build a GrepDash dashboard",
    description: "Write a GrepDash dashboard (HCL) for a goal from the tables that exist, and check it.",
    arguments: [{ name: "goal", description: "What the dashboard should show", required: true }],
    render: (a) =>
      `Build a GrepDash dashboard for: ${a.goal}

1. Find the relevant tables with SHOW TABLES and describe_table. Try each panel's query with execute_sql or execute_tql before using it.
2. Write the dashboard in the format below. Prefer timeseries panels for trends, stat panels for headline numbers, logs panels for log tables.
3. Run validate_dashboard and fix every error before returning the HCL.

${DASHBOARD_FORMAT}`,
  },
  {
    name: "import_logs",
    title: "Import JSON logs",
    description: "Turn a sample of JSON log records into a table through a GrepDash import draft.",
    arguments: [
      { name: "table", description: "Target table (optional)" },
      { name: "timestamp", description: "The field holding the time (optional)" },
    ],
    render: (a) =>
      `Help me import JSON log records into GreptimeDB with a GrepDash import draft.

1. Ask me for a few sample records if I haven't given them, then call create_draft with task import-logs and the records as sample.
2. Look at the draft's steps and issues. Use update_draft (with the revision you read) to set${opt(a.timestamp, (t) => ` the timestamp field to ${t},`)} field names, types and tag/field roles${opt(a.table, (t) => `, and the target table ${t}`)}.
3. Call preview_draft. Explain the mapped rows and the dry-run columns, and any record that fails, with its field.
4. Only when I confirm, call apply_draft with the previewed revision. It writes the sample once; it is not a continuous import.`,
  },
  {
    name: "dashboard_format",
    title: "GrepDash dashboard format",
    description: "The HCL format of GrepDash dashboards, for reference.",
    arguments: [],
    render: () => DASHBOARD_FORMAT,
  },
];
