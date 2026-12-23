// Dashboards that come with GrepDash, made of what GreptimeDB's OTLP endpoint writes: one click adds a copy
// to edit like any other.

const T = "opentelemetry_traces";
const SERVER = `span_kind = 'SPAN_KIND_SERVER' AND service_name IN ($service) AND $__timeFilter("timestamp")`;
const ERRORS = `sum(CASE WHEN span_status_code = 'STATUS_CODE_ERROR' THEN 1 ELSE 0 END)`;

/** Requests, errors and duration of each service, from its server spans; HTTP and database calls below. */
export const SERVICES_DASHBOARD = `# Services, from the spans in ${T} (OpenTelemetry traces).
# Requests are server spans; the HTTP and Database rows read the attributes
# http.status_code, http.route and db.system, where the services set them.
dashboard "services" {
  title       = "Services"
  description = "Requests, errors and duration of each service, from its traces"
  time_range  = "1h"
  refresh     = "30s"
  tags        = ["traces", "preset"]

  variable "service" {
    multi = true
    all   = true
    query = "SELECT DISTINCT service_name FROM ${T} ORDER BY service_name"
  }

  row "Requests" {
    panel "requests" {
      title  = "Requests"
      type   = "stat"
      width  = 6
      height = 4
      sql    = <<-SQL
        SELECT count(*) FROM ${T} WHERE ${SERVER}
      SQL
    }

    panel "error_rate" {
      title      = "Error rate"
      type       = "stat"
      width      = 6
      height     = 4
      unit       = "percent"
      decimals   = 2
      thresholds = [{ value = 1, color = "#e08a1e" }, { value = 5, color = "#e34948" }]
      sql        = <<-SQL
        SELECT 100.0 * ${ERRORS} / count(*) FROM ${T} WHERE ${SERVER}
      SQL
    }

    panel "p50" {
      title  = "Median duration"
      type   = "stat"
      width  = 6
      height = 4
      unit   = "ms"
      sql    = <<-SQL
        SELECT approx_percentile_cont(duration_nano, 0.5) / 1000000.0 FROM ${T} WHERE ${SERVER}
      SQL
    }

    panel "p95" {
      title  = "p95 duration"
      type   = "stat"
      width  = 6
      height = 4
      unit   = "ms"
      sql    = <<-SQL
        SELECT approx_percentile_cont(duration_nano, 0.95) / 1000000.0 FROM ${T} WHERE ${SERVER}
      SQL
    }

    panel "requests_by_service" {
      title  = "Requests by service"
      type   = "timeseries"
      width  = 8
      height = 8
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, "timestamp") AS t, service_name, count(*) AS requests
        FROM ${T}
        WHERE ${SERVER}
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }

    panel "errors_by_service" {
      title  = "Errors by service"
      type   = "timeseries"
      width  = 8
      height = 8
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, "timestamp") AS t, service_name, ${ERRORS} AS errors
        FROM ${T}
        WHERE ${SERVER}
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }

    panel "p95_by_service" {
      title  = "p95 duration by service"
      type   = "timeseries"
      width  = 8
      height = 8
      unit   = "ms"
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, "timestamp") AS t, service_name, approx_percentile_cont(duration_nano, 0.95) / 1000000.0 AS p95
        FROM ${T}
        WHERE ${SERVER}
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }
  }

  row "Operations" {
    panel "operations" {
      title  = "Operations: the busiest first"
      type   = "table"
      width  = 24
      height = 9
      sql    = <<-SQL
        SELECT service_name AS service, span_name AS operation, count(*) AS requests, ${ERRORS} AS errors,
          round(100.0 * ${ERRORS} / count(*), 2) AS error_percent,
          round(approx_percentile_cont(duration_nano, 0.5) / 1000000.0, 2) AS p50_ms,
          round(approx_percentile_cont(duration_nano, 0.95) / 1000000.0, 2) AS p95_ms
        FROM ${T}
        WHERE ${SERVER}
        GROUP BY 1, 2
        ORDER BY requests DESC
        LIMIT 50
      SQL
    }
  }

  row "HTTP" {
    panel "http_status" {
      title  = "Responses by status code"
      type   = "timeseries"
      width  = 12
      height = 8
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, "timestamp") AS t, CAST("span_attributes.http.status_code" AS STRING) AS status, count(*) AS responses
        FROM ${T}
        WHERE "span_attributes.http.status_code" IS NOT NULL AND ${SERVER}
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }

    panel "http_routes" {
      title  = "Routes: the slowest first"
      type   = "table"
      width  = 12
      height = 8
      sql    = <<-SQL
        SELECT "span_attributes.http.route" AS route, count(*) AS requests, ${ERRORS} AS errors,
          round(approx_percentile_cont(duration_nano, 0.95) / 1000000.0, 2) AS p95_ms
        FROM ${T}
        WHERE "span_attributes.http.route" IS NOT NULL AND ${SERVER}
        GROUP BY 1
        ORDER BY p95_ms DESC
        LIMIT 30
      SQL
    }
  }

  row "Database" {
    panel "db_calls" {
      title  = "Database calls by system"
      type   = "timeseries"
      width  = 12
      height = 8
      sql    = <<-SQL
        SELECT date_bin('$__interval'::INTERVAL, "timestamp") AS t, "span_attributes.db.system" AS system, count(*) AS calls
        FROM ${T}
        WHERE "span_attributes.db.system" IS NOT NULL AND service_name IN ($service) AND $__timeFilter("timestamp")
        GROUP BY 1, 2
        ORDER BY 1
      SQL
    }

    panel "db_slowest" {
      title  = "Database calls: the slowest first"
      type   = "table"
      width  = 12
      height = 8
      sql    = <<-SQL
        SELECT "span_attributes.db.system" AS system, span_name AS statement, service_name AS service, count(*) AS calls,
          round(approx_percentile_cont(duration_nano, 0.95) / 1000000.0, 2) AS p95_ms
        FROM ${T}
        WHERE "span_attributes.db.system" IS NOT NULL AND service_name IN ($service) AND $__timeFilter("timestamp")
        GROUP BY 1, 2, 3
        ORDER BY p95_ms DESC
        LIMIT 30
      SQL
    }
  }
}
`;

export interface Preset {
  id: string;
  label: string;
  hcl: string;
}

export const PRESETS: Preset[] = [{ id: "services", label: "Services (from traces)", hcl: SERVICES_DASHBOARD }];
