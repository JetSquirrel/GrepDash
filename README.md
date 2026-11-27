# GrepDash

An unofficial dashboard for [GreptimeDB](https://github.com/GreptimeTeam/greptimedb), built with
[NSH](https://nsh.dev) (native UI from TSX) and [nsh-o11y](https://jetsquirrel.github.io/nsh-o11y/) charts.
It runs as a native desktop app (Windows, macOS, Linux) and on the web from one codebase.

The official dashboard ([GreptimeTeam/dashboard](https://github.com/GreptimeTeam/dashboard), live at
[live.cloud.greptime.cn](https://live.cloud.greptime.cn/dashboard/#/dashboard/query)) is a Vue app; GrepDash
talks to the same HTTP API.

## Pages

| Page     | What it does |
|----------|--------------|
| Query    | SQL editor (`Ctrl/Cmd+Enter` runs; the last query is kept on the device), results in a virtualized table, a time-series chart when the result has a timestamp and a number column (one series per tag combination), several statements → one tab per result |
| Metrics  | PromQL range queries over 5m…7d, 10 s auto refresh, and a list of what PromQL can select: metric-engine names plus every table with numeric fields (`table{__field__="f"}` for multi-field tables, as InfluxDB line protocol makes) |
| Logs     | Any table read as logs: the time, level, message, service and trace columns are found by name, an SQL `WHERE` filter, level toggles, search and a volume histogram (`LogView`) |
| Tables   | Databases and tables from `information_schema`, a table's columns (`DESC TABLE`), open it in Query |
| Settings | URL, database, Basic auth user/password (the password is kept only when asked), timezone (`x-greptime-timezone`) |

## Run

Needs [NSH](https://nsh.dev/docs/getting-started) 0.7+ and Rust (nsh-o11y has a Rust crate).

```sh
nsh run .                 # desktop, hot reload
nsh run . --target web    # browser
nsh check .               # type check
nsh test .                # headless tests (GreptimeDB stubbed)
nsh package . --target windows   # or macos / linux / web
```

Start a GreptimeDB to point it at:

```sh
greptime standalone start   # HTTP on http://localhost:4000
```

## GreptimeDB API used

| Call | Endpoint |
|------|----------|
| SQL | `POST /v1/sql?db=<db>` with form body `sql=…` |
| PromQL | `GET /v1/prometheus/api/v1/query_range?query&start&end&step&db` |
| Metric names | `GET /v1/prometheus/api/v1/label/__name__/values` |
| Health | `GET /health`, then `SELECT version()` |

Int64 values past 2^53 (nanosecond timestamps, ids) are kept as strings when parsing, so they don't lose precision.

## Layout

```
App.tsx                 shell: tabs, connection status, light/dark
src/greptime.ts         HTTP client, big-int-safe JSON, timestamp conversion
src/config.ts           connection settings, saved on the device
src/results.ts          SQL rows / PromQL matrices → nsh-o11y chart data
src/pages/*.tsx         Query, Metrics, Logs, Tables, Settings
App.test.tsx            UI tests against a stubbed GreptimeDB
src/lib.test.ts         unit tests
```

## Roadmap

- Traces (`TraceWaterfall`, `ServiceMap`) over `opentelemetry_traces`
- Log pipelines and InfluxDB line-protocol ingest
- Flows
- Saved queries and dashboards
