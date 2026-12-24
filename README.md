# GrepDash

An observability workspace for [GreptimeDB](https://github.com/GreptimeTeam/greptimedb), built with
[NSH](https://nsh.dev) (native UI from TSX) and [nsh-o11y](https://jetsquirrel.github.io/nsh-o11y/) charts.
One codebase runs as a native desktop app (Windows, macOS, Linux) and in the browser.

It covers what the official dashboard ([GreptimeTeam/dashboard](https://github.com/GreptimeTeam/dashboard))
does for day-to-day work, over the same HTTP API.

## Features

| Page | What it does |
|------|--------------|
| **Dashboards** | **Presets** adds a ready-made dashboard to edit like any other: **Services** has each service's requests, error rate and median / p95 duration from its server spans, its operations, HTTP status codes and routes, and database calls. It reads the table's columns first, so it works with either version of the HTTP and database attribute names (`http.response.status_code` or `http.status_code`, `db.system.name` or `db.system`) and leaves out a panel whose attributes no span has set. Dashboards as HCL code: rows of panels (time series, stat, table, logs, bar, text) over PromQL, SQL or a **query builder** (no SQL), variables (including databases, tables, columns and column values), Grafana-style macros and the GreptimeDB Grafana datasource's. On a computer, panels move and resize right on an open dashboard: drag a header to move one, even into another row, or an edge or the corner to resize it. The others make room as you drag, letting go saves, and **Undo** takes it back. **Edit** also adds and removes panels in **Graph** view, and has a **Code** view (the HCL, problems listed by line). Layout changes rewrite only the changed lines of the HCL, so its comments and layout stay. **Add panel** templates; **import Grafana dashboard JSON** |
| **Metrics** | PromQL range queries, metric explorer (metric-engine names **and** every table with numeric fields, as `table{__field__="f"}`), label browser that adds matchers, time range, step, auto refresh, per-series last / min / max / mean |
| **Logs** | Any table read as logs (time, level, message, service, trace columns found by name). A [search language](#log-search) over the message and every column, plus a SQL `WHERE`. Session recording lines (scope `rum.rr-web`) stay out unless the search names that scope. A **filter sidebar** lists each text column's most frequent values with their counts: click one to keep its lines, **−** to leave them out. **Patterns** groups the lines found by their shape (`payment gateway timeout after <*>ms`), the most frequent first; click one to search for it. Line details filter by any field, show the **surrounding lines** (30 seconds each side, whatever the search) and jump to the trace. **Saved searches**, live tail, level toggles and volume histogram |
| **Traces** | Search `opentelemetry_traces` by service, operation, duration, status and span attributes; waterfall with critical path, span attributes and events; service map of every call in the time range, counted by the database, with the databases, caches and other services that have no spans of their own, named from the calls to them (`peer.service`, `db.namespace`, `server.address`, …); jump to the trace's logs; **Compare** shows what sets the slow or failed spans apart from the rest: each attribute's values among the spans selected (failed ones with Errors, those over **min ms**, else the slowest 5%) beside the others, the most different first, with **+** / **−** to filter by a value. Attributes with more than 50 different values (measurements, ids) are left out |
| **Sessions** | Client sessions (RUM): what one person did in the browser. A session is the spans of `opentelemetry_traces` that share a session id attribute: `session.id` (OpenTelemetry's web SDK) or `rum.sessionId` (the HyperDX browser SDK). The list shows who, how long, how many events, traces and errors, searched by user or session id, or only those with errors. A session's **events** are its spans in order, as page loads, actions, requests and errors, each with what it was about (the element clicked, the page opened, the URL and status of a request); **Highlighted** keeps what the person did and what failed, with the same action repeated within 50 ms shown once as `×N`, and an event opens its trace. Where spans carry both, the browser's `rum.sessionId` is used before the backend's `session.id`. **Replay** plays the session's [rrweb](https://www.rrweb.io) recording when its page sent one as OTLP logs into `opentelemetry_logs` (as the HyperDX browser SDK does); the player is loaded from cdn.jsdelivr.net, the only site the app's web view may reach |
| **Alerts** | Alerts are [GreptimeDB triggers](https://docs.greptime.com/enterprise/trigger/): a query the database itself runs at an interval, whose rows are alerts sent to a webhook in Prometheus Alertmanager's format. The page lists the triggers with their firing and pending alerts (labels, annotations, when each became active, fired, resolved and was last sent), and refreshes every 30 seconds. **New alert** is a form: name, query (**Try the query** counts the rows that would alert now), how often it runs, how long before it fires, how long it keeps firing, severity, summary and webhook, with the `CREATE TRIGGER` statement shown as you fill it in. In Logs, the saved-search menu's **Alert when lines match this search…** starts one from the search. A database without triggers is told apart, and the page says so |
| **Start a task** | Task templates built from reusable steps. **Import JSON logs**: paste or open records, map fields, parse the timestamp, choose the target table. Mapped rows appear as you edit. Failing values name their record and field and can be corrected in place. **Preview** runs GreptimeDB's pipeline dry run and writes nothing; **Write these records** saves the generated pipeline, writes one batch, then offers to open the table. **Aggregate over time**: source table, time column, window, grouping, aggregate and result table. Preview a bounded query; **Create continuous aggregation** is the only action that creates a Flow. **Browse a table**: columns, filters and a row limit, then **Continue in SQL**. Three more follow posts on the GreptimeDB blog, each linked from its card. **Find anomalies** ([scoring functions](https://greptime.com/blogs/2026-06-03-greptimedb-anomaly-detection-functions.html)): score a numeric column per series with `anomaly_score_mad`, `anomaly_score_zscore` or `anomaly_score_iqr` over a window, then list the values above a threshold. **Search logs** ([Loki migration](https://greptime.com/blogs/2026-07-23-from-loki-to-greptimedb-dual-write-migration.html)): whole words with `matches_term` (with the DDL to add a full-text index) or substrings with `LIKE`, ignoring case or not, plus tag filters over a bounded time range. **Set data retention** ([TTL per database](https://greptime.com/blogs/2026-10-19-satellite-rd-influxdb-to-greptimedb.html)): reads a table's or database's TTL with `SHOW CREATE`, then sets or unsets it after a confirmation that says what will be deleted. Every task shows its steps as a connected sequence. Selecting a step shows its settings and its sample input and output. **Insert** adds a compatible module between steps. Drag a step's handle, or use its up and down buttons or Alt+↑/↓, to reorder it. Optional steps can be removed. A move that would put a step before a field it needs is refused, names that field and keeps the previous order |
| **Data** | One page, a tab each. **Tables**: browse tables, inspect columns and DDL. **SQL**: suggestions of tables, columns and functions as you type, run a selection, explain a query, or revisit history; queries from Logs, Traces, Write and Flows open here, and results include sortable rows, time-series charts, and CSV / TSV / JSON / Markdown export. **Write**: InfluxDB line protocol (any precision), logs through a pipeline (NDJSON / JSON / text), from a file or pasted. **Pipelines**: list, YAML editor, save a new version, delete, dry-run on sample data. **Flows**: list, definition, sink, flush, drop, new-flow template. A task's result buttons open the matching tab |
| **Settings** | Several connections (URL, database, Basic auth, timezone; password kept only when asked), theme, preview size, the [interface](#your-own-interface) (sidebar, home page, colors), and setup for AI assistants: install the [MCP server](#mcp-server) and copy the setup for Claude Code or a JSON config |

Also: light / dark / system theme, collapsible sidebar, database and connection switchers in the top bar,
toasts, keyboard shortcuts (`Ctrl/Cmd+Enter` run, `Ctrl/Cmd+Shift+Enter` explain, `Ctrl/Cmd+T` new tab).

## Dashboards in HCL

```hcl
dashboard "service-overview" {
  title      = "Service overview"
  time_range = "1h"            # 5m 15m 30m 1h 3h 6h 12h 24h 2d 7d 30d
  refresh    = "30s"           # off 5s 10s 30s 1m

  variable "host" {
    query = "SELECT DISTINCT host FROM host_stats ORDER BY host"   # or values = [...], or promql = "label_values(up, host)"
    multi = true                  # optionally set default = ["web-1", "web-2"]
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
      promql     = "max(http_latency_ms{__field__=\"p99\", host=~\"$host\"})"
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
```

- Several queries in one panel: repeat `query { promql = "…"  legend = "{{label}}" }` blocks.
- Panel attributes: `title`, `type`, `width`, `height`, `description`, `unit`, `decimals`, `min`, `max`, `stacked`, `thresholds`, `content` (text panels), `histogram` (logs panels: log volume by level).
- Macros: SQL takes `$__timeFilter(col)`, `$__timeFrom()`, `$__timeTo()`, `$__timeGroup(col, $__interval)`, `$__interval`, and the [GreptimeDB Grafana datasource](https://github.com/GreptimeTeam/greptimedb-grafana-datasource)'s `$__timeFilter_ms(col)`, `$__dateFilter(col)`, `$__dateTimeFilter(date, time)` (or `$__dt`), `$__fromTime`, `$__toTime`, `$__timeInterval(col)`, `$__interval_s` and `$__conditionalAll(condition, $var)` (the condition, or `1=1` when the variable is All); PromQL takes `$__interval`, `$__rate_interval`, `$__range`. Variables read `$name`, `${name}` or `[[name]]`; with **All** chosen, a SQL comparison with the variable drops out and PromQL reads `.*`.

- Create nested folders from **Dashboards → New folder**. New and imported dashboards are saved in the current folder. Use the folder button beside a dashboard to move it. Existing dashboards appear at the root.
- Set `multi = true` to select several values per variable. SQL turns `host = '$host'` into an `IN` list and PromQL turns `host="$host"` into an escaped regex matcher. Explicit formats include `${host:regex}`, `${host:sqlstring}`, `${host:singlequote}`, `${host:doublequote}`, `${host:csv}`, `${host:pipe}`, `${host:json}`, `${host:text}` and `${host:raw}`. Grafana imports preserve multi-select defaults.

### Query builder

A `builder` block describes a panel's query without SQL, as the GreptimeDB Grafana datasource's builder does. GrepDash writes the SQL, including the time filter and variables:

```hcl
panel "cpu" {
  type = "timeseries"
  builder {
    table      = "host_stats"
    time       = "greptime_timestamp"   # filtered to the dashboard's range
    mode       = "trend"                # list, aggregate or trend (default: trend with aggregates, else list)
    bucket     = "auto"                 # auto (the step), a duration (5m), or minute hour day week month quarter year
    aggregates = ["avg(cpu)", "p99(latency_ms) as p99", { fn = "count" }]
    group_by   = ["host"]
    filters    = [{ column = "host", op = "=", value = "$host" }, { column = "dc", op = "in", value = ["us", "eu"] }]
    order_by   = ["p99 desc"]
    limit      = 0                      # none; a trend's LIMIT would cut across series
    legend     = "{{host}}"
  }
}
```

- **Modes:** `list` shows rows as they are (`columns = [...]`, newest first). `aggregate` returns one row per group. `trend` returns one row per group and time bucket.
- **Aggregates:** `avg`, `min`, `max`, `sum`, `count`, `count_distinct`, `stddev`, `p50`, `p90`, `p95` and `p99` (`approx_percentile_cont`).
- **Filter operators:** `=` `!=` `<` `<=` `>` `>=` `in` `not in` `like` `not like` `contains` `matches` (`matches_term`) `is null` `is not null` `is empty` `is not empty`.
- **Calendar buckets** truncate with `date_trunc`, as the [GreptimeDB Metabase driver](https://github.com/GreptimeTeam/greptimedb-metabase-driver) groups time. Weeks start on Monday.
- **Add panel → Builder panel** inserts an example.

### Log search

The Logs page's search box takes words and `column:value` filters; the filter sidebar and the **+** / **−** buttons of a line's fields write the same words into it.

| Search | Finds lines where |
|--------|-------------------|
| `timeout "gateway error"` | the message contains each word or phrase, in any case |
| `pay*ment` | `*` stands for any text |
| `level:error` &nbsp; `service:"check out"` | the column equals the value |
| `host:web-*` | the column is like the pattern |
| `latency_ms:>500` | the column compares: `>` `>=` `<` `<=` |
| `trace_id:*` | the column has a value |
| `log_attributes.http.method:GET` | a path inside a JSON column has the value |
| `-level:debug` &nbsp; `NOT cache` | not |
| `a b` &nbsp; `a AND b` &nbsp; `a OR b` &nbsp; `( … )` | both, either, grouping |

A word with a colon whose left side is not a column (`10:30:01`, `http://…`) is searched as text. The button beside the limit opens the SQL the search became.

### Variables

Beside `values`, `query` (SQL) and `promql` (`label_values(…)`), a variable can list `databases = true` (system schemas left out), `tables = true`, `columns = "table"`, or a column's distinct values with `table = "host_stats"` and `column = "host"`.

**Grafana import** turns a dashboard's JSON model into this HCL: panel types, grid sizes, rows (collapsed ones too), PromQL and SQL targets, legends, units, min/max, thresholds, custom / query / constant variables, time range and refresh. Dashboards made with the GreptimeDB Grafana datasource keep their builder queries as `builder` blocks and their guided variables (databases, tables, columns, column values). A builder query that ORs filters is imported as its raw SQL. The import lists what it couldn't carry over (Loki or Elasticsearch queries, plugin panels, annotations, links).

## Your own interface

What the sidebar lists, the page GrepDash opens on, and its colors are one HCL file, edited in **Settings → Interface → Customize**:

```hcl
interface {
  home  = "dashboard:service-overview"
  theme = { primary = "#14a37f", dark = { primary = "#2fc79d" } }

  section "On call" {
    items = ["dashboard:service-overview", "logs", "traces"]
  }
}
```

- **Items** are pages (`dashboards`, `metrics`, `logs`, `traces`, `sessions`, `alerts`, `tasks`, `data`) or one dashboard, `dashboard:<id>`, by the name in its `dashboard "<id>"` block. Pages no section lists are hidden from the sidebar; links to them still work. Settings is always at the bottom. Without `section` blocks, the sidebar stays as built in.
- **Theme** colors have the names in `nsh.json`'s `theme` (`primary`, `background`, `sidebar`, `chart-1`, …). They apply to both appearances, and `light = { … }` or `dark = { … }` sets one. `radius` is a length such as `"4px"`.
- **On desktop** it is `interface.hcl` in the app's data folder. Settings shows the path. GrepDash follows the file, so a change made by an editor or an AI assistant shows within a second or two. On phones and the web it is kept in the app's storage.
- **With errors**, the last good interface stays, and the problems are listed by line.
- **To go back**, use **Reset to built-in**, or Ctrl/Cmd+Alt+Shift+D from anywhere. The old file is kept as `interface.previous.hcl`, and Settings can bring it back.

## Run

Needs [NSH](https://nsh.dev/docs/getting-started) 0.11.0+ and Rust to build nsh-o11y 0.5.0. From an older NSH, run `nsh upgrade`.
For Web builds, run `rustup target add wasm32-unknown-unknown` and put a WebAssembly-capable `clang` and `llvm-ar` on `PATH` (Apple's `clang` has no WebAssembly target: use Homebrew's `llvm`). See the [NSH Web build requirements](https://nsh.dev/docs/web/).

```sh
nsh run .                        # desktop, hot reload
nsh run . --target web           # browser
nsh check .                      # type check
nsh test .                       # headless tests, GreptimeDB stubbed
nsh test Navigation.test.tsx --target macos   # sidebar regression tests on the real AppKit host
nsh test Programs.test.tsx --target macos     # runs the shell, curl, tar and checksum tool the installers use
nsh package . --target windows   # or macos / linux / web
```

### No GreptimeDB yet?

If nothing answers at `localhost`, a banner offers to set one up. In **Settings → GreptimeDB on this
computer**, the desktop app can:

- install the latest official release for your OS and CPU (Windows x64, macOS Intel and Apple silicon, Linux x64 and arm64). It
  downloads the release from GitHub with the system's `curl`, checks it against the release's published SHA-256 (with
  `certutil`, `shasum` or `sha256sum`), and unpacks it with `tar` into the app's data folder (`…/greptimedb/<version>`);
- start it standalone (`greptime standalone start --data-home …/greptimedb/data`), wait for `/health`, and switch
  GrepDash to a `localhost:4000` connection;
- stop it, or start it whenever GrepDash opens.

A `greptime` already on `PATH` is offered first, and a GreptimeDB that already answers on port 4000 is used as it is.
Nothing is installed system-wide.

For this, `nsh.json` declares capabilities: any network host, https links, the clipboard, the app's data folder, and
the programs listed in `process.execute`. NSH grants a program only by exact name or absolute path, and the per-user
data folder can't be named there, so the installed copy is started through the system shell (`cmd.exe` / `/bin/sh`,
granted by path). It runs from GrepDash's `greptimedb` folder with relative paths, and the release name is checked to
contain only plain characters before it reaches the command line. The web build, and any other build that can't run programs, shows the Docker command and
the download links instead.

### Try it with demo data

```sh
greptime standalone start                  # GreptimeDB, HTTP on :4000
bun scripts/datagen.ts --backfill-minutes 60
```

`scripts/datagen.ts` writes an hour of history, then keeps writing every 5 seconds: host metrics (line
protocol), app logs linked to traces (SQL), and request traces across five services (OTLP protobuf, so
they land in the real `opentelemetry_traces` schema).

## MCP server

`mcp/server.ts` serves GreptimeDB to MCP clients such as Claude Code, Claude Desktop and editors. It is modelled on [greptimedb-mcp-server](https://github.com/GreptimeTeam/greptimedb-mcp-server) and adds GrepDash dashboards and Data Tools drafts. It talks to the same HTTP API as the app and reuses `src/lib`.

**From the app.** Each release from 0.2.0 on also publishes the server as a standalone program for each platform: `grepdash-mcp-<version>-<os>-<arch>.tar.gz`, listed in `SHA256SUMS`. In GrepDash, **Settings → AI assistants (MCP)** downloads the one matching the app's version and checks it against `SHA256SUMS`. It keeps the program in the app's data folder. The card then shows a `claude mcp add` command and a JSON config, ready to copy. Both point at the active connection, read-only unless you allow writes. If the connection has a user, the password is left out as `<password>`, to fill in after pasting. The programs can also be downloaded from the release page and run as `grepdash-mcp --help`.

**From source.** It needs only [Bun](https://bun.sh), with no other dependencies.

```sh
bun mcp/server.ts --help
claude mcp add grepdash -- bun /path/to/grepdash/mcp/server.ts --url http://localhost:4000 --database public
```

For a client that reads JSON configuration:

```json
{
  "mcpServers": {
    "grepdash": {
      "command": "bun",
      "args": ["/path/to/grepdash/mcp/server.ts"],
      "env": { "GREPTIMEDB_URL": "http://localhost:4000", "GREPTIMEDB_DATABASE": "public" }
    }
  }
}
```

| Tools | |
|------|--|
| **Query** | `execute_sql` (CSV / JSON / Markdown, row limit), `execute_tql` (PromQL over a time range, `now-1h` style times), `query_range` (`ALIGN … BY … FILL`), `describe_table` (semantic types, DDL, latest rows), `explain_query` (SQL or TQL, optionally analyze), `health_check` |
| **Pipelines** | `list_pipelines`, `dryrun_pipeline`, `create_pipeline`\*, `delete_pipeline`\* |
| **Dashboards** | `validate_dashboard` (GrepDash HCL, problems by line), `import_grafana_dashboard` (Grafana JSON to HCL) |
| **Task drafts** | `list_task_templates`, `create_draft`, `get_draft`, `list_drafts`, `update_draft` (set / insert / move / remove steps at a revision), `preview_draft` (writes nothing), `apply_draft`\* (never for a retention change, which only the app applies, after the user confirms) |

Resources: `greptime://{table}/data` (100 rows, CSV), `greptime://{table}/schema`, `grepdash://tasks` (templates and module definitions) and `grepdash://drafts/{id}`.
Prompts: `explore_database`, `investigate_logs`, `build_dashboard`, `import_logs` and `dashboard_format`.

**Safety.** The server is read-only by default. Tools marked \* and writing SQL are refused until you start it with `--allow-write true`.
- **The read-only gate:** a read-only server runs only SELECT, WITH, SHOW, DESC, EXPLAIN, TQL and VALUES. It checks every statement in a multi-statement query. It refuses INTO, INSERT, UPDATE, DELETE and MERGE anywhere in a statement, and also refuses GreptimeDB admin functions such as `flush_table(…)`. The gate reads each query four ways: with and without backslash escapes, and with and without nested comments. The query must pass every reading, so a quote or comment that GreptimeDB reads differently cannot hide a statement.
- **Masking:** values in sensitive-looking columns (password, token, api_key, secret, card numbers and similar) show as `******`. Patterns of five or more letters match anywhere in a column name, so `x-api-key` and `userApiKey` are masked. Shorter patterns such as `pin` or `auth` must match a whole word, so `shipping` and `author` are not masked. Add patterns with `--mask-patterns`, or turn masking off with `--mask-enabled false`.
- **Limits:** results are cut to the row limit and to `--max-result-bytes` (1 MiB by default). The output says what was cut.
- **Audit log:** each tool call is logged to stderr. Turn this off with `--audit-enabled false`.
- **HTTP transport:** `--transport http` serves stateless Streamable HTTP at `/mcp` on `127.0.0.1:8080`. Browser requests are refused unless their Origin is in `--allowed-origins`.

**Drafts.** A draft is one JSON file, in the format and with the module rules of the **Start a task** page. An assistant set up from **Settings → AI assistants (MCP)** keeps them in the app's data folder (`--drafts-dir`), and GrepDash lists them in **Start a task** under **Prepared by an assistant**, within a second or two:
- **You run it.** Open a draft to check its steps, change them and preview the result. Nothing is written until you press the task's own button. An assistant started with `--allow-write true` can also apply import and aggregation drafts itself.
- **Edits go both ways.** Each save names the revision it was read at, and a save from an older revision is refused. If both sides changed a draft, GrepDash asks which version to keep.
- **The right server.** A draft names the server and database it was prepared for, without credentials. Opening it switches to that connection, or says that GrepDash has none for it.
- **Written once.** An imported revision is marked as written, so neither side imports the same records again.

Without `--drafts-dir`, as when the server runs from source, drafts are in `~/.grepdash/drafts`, where the app does not look. Assistants set up before GrepDash listed drafts need the setup from Settings again. A malformed timestamp in the sample is reported with its record and field.

Run the tests with `bun test ./mcp`. They use a stubbed GreptimeDB.

## Desktop releases

[Desktop binaries](.github/workflows/binary-release.yml) builds a Windows x86-64 portable ZIP, a Linux x86-64 tarball, and a macOS Apple Silicon ZIP. Pull requests, pushes to `main`, and manual runs upload the packages as GitHub Actions artifacts. The macOS app is ad hoc signed and has no notarization.

To publish, raise `version` and `build` in `nsh.json` and merge that to `main`. When the checks and packages pass on `main` and `v<version>` has no published release yet, the workflow tags that commit and publishes a GitHub Release with all three binaries and `SHA256SUMS`. Later merges at the same version publish nothing. Pushing a `v<version>` tag yourself (for example, `v0.1.1`) publishes the same way, from the tagged commit.

## GreptimeDB API used

| Call | Endpoint |
|------|----------|
| SQL | `POST /v1/sql?db=` (form `sql=`) |
| PromQL | `GET /v1/prometheus/api/v1/{query_range, labels, label/<name>/values}` |
| Line protocol | `POST /v1/influxdb/write?db=&precision=` |
| Logs | `POST /v1/events/logs?db=&table=&pipeline_name=` |
| Pipelines | `POST /v1/events/pipelines/<name>` (YAML), `DELETE …?version=`, `POST /v1/events/pipelines/dryrun` |
| Health | `GET /health`, `SELECT version()` |

Every request sends `x-greptime-timezone`, and Basic auth when a user is set. Int64 values past 2^53
(nanosecond timestamps, ids) are kept exact.

## Layout

```
App.tsx                  shell: sidebar, top bar, pages, toasts
src/lib/                 GreptimeDB client, traces, result formatting / export / charts
src/state/               connections, preferences, query tabs and history, cross-page links
src/ui/                  icons (canvas-drawn), kit (buttons, fields, badges, …), result table, time range
src/shell/               sidebar, top bar, toasts
src/pages/               one file per page (query/ has the editor and schema explorer, tasks/ the task templates)
src/lib/interface.ts     the interface file: what it may say, problems by line
src/lib/workflow.ts      task drafts and module definitions: defaults, needed fields, validation, SQL / pipeline output
scripts/datagen.ts       demo telemetry writer (bun)
mcp/                     MCP server (bun): server.ts, tools.ts, guard.ts (read-only gate, masking), tests in *.spec.ts
App.test.tsx             UI tests against a stubbed GreptimeDB
src/lib/lib.test.ts      unit tests
```

## Not yet

- PromQL autocomplete, SQL autocomplete from the schema
- Log pipeline editor with live preview as you type
- Branching workflows (task steps are an ordered sequence)
