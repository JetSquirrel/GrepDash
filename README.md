# GrepDash

An unofficial dashboard for [GreptimeDB](https://github.com/GreptimeTeam/greptimedb), built with
[NSH](https://nsh.dev) (native UI from TSX) and [nsh-o11y](https://jetsquirrel.github.io/nsh-o11y/) charts.
One codebase runs as a native desktop app (Windows, macOS, Linux) and in the browser.

It covers what the official dashboard ([GreptimeTeam/dashboard](https://github.com/GreptimeTeam/dashboard))
does for day-to-day work, over the same HTTP API.

## Features

| Page | What it does |
|------|--------------|
| **SQL Query** | Query tabs (kept between runs), schema explorer (tables → columns with time index / tag / field marks; double-press to preview or insert), history, Run selection, **Explain** and **Explain Analyze**, cancel. Results: sortable virtualized table, NULLs marked, double-press to copy a cell, chart view for time series (one series per tag combination), copy as CSV / TSV / JSON / Markdown, one tab per statement |
| **Metrics** | PromQL range queries, metric explorer (metric-engine names **and** every table with numeric fields, as `table{__field__="f"}`), label browser that adds matchers, time range, step, auto refresh, per-series last / min / max / mean |
| **Logs** | Any table read as logs (time, level, message, service, trace columns found by name), message search, SQL `WHERE`, live tail, level toggles and volume histogram, line details, jump to the trace |
| **Traces** | Search `opentelemetry_traces` by service, operation, duration, status and span attributes; waterfall with critical path, span attributes and events; service map; jump to the trace's logs |
| **Tables** | Tables with engine and row estimates; columns, data preview, DDL |
| **Ingest** | InfluxDB line protocol (any precision), logs through a pipeline (NDJSON / JSON / text), from a file or pasted |
| **Pipelines** | List, YAML editor, save a new version, delete, dry-run on sample data |
| **Flows** | List, definition, sink, flush, drop, new-flow template |
| **Settings** | Several connections (URL, database, Basic auth, timezone; password kept only when asked), theme, preview size |

Also: light / dark / system theme, collapsible sidebar, database and connection switchers in the top bar,
toasts, keyboard shortcuts (`Ctrl/Cmd+Enter` run, `Ctrl/Cmd+Shift+Enter` explain, `Ctrl/Cmd+T` new tab).

## Run

Needs [NSH](https://nsh.dev/docs/getting-started) 0.7+ and Rust (nsh-o11y has a Rust crate; the first build takes a while).

```sh
nsh run .                        # desktop, hot reload
nsh run . --target web           # browser
nsh check .                      # type check
nsh test .                       # 26 headless tests, GreptimeDB stubbed
nsh package . --target windows   # or macos / linux / web
```

### Try it with demo data

```sh
greptime standalone start                  # GreptimeDB, HTTP on :4000
bun scripts/datagen.ts --backfill-minutes 60
```

`scripts/datagen.ts` writes an hour of history, then keeps writing every 5 seconds: host metrics (line
protocol), app logs linked to traces (SQL), and request traces across five services (OTLP protobuf, so
they land in the real `opentelemetry_traces` schema).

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
src/pages/               one file per page (query/ has the editor and schema explorer)
scripts/datagen.ts       demo telemetry writer (bun)
App.test.tsx             UI tests against a stubbed GreptimeDB
src/lib/lib.test.ts      unit tests
```

## Not yet

- Perses-style saved dashboards
- PromQL autocomplete, SQL autocomplete from the schema
- Log pipeline editor with live preview as you type
