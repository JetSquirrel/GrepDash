import { effect, Picker, signal, Text, untracked, View } from "nsh";
import { BUILTIN_PIPELINES, errorMessage, influxWrite, ingestLogs, listPipelines, type Precision } from "../lib/greptime";
import { openInQuery, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, Dropdown, ErrorBox, Segmented, TabBar, TextArea, TextField } from "../ui/kit";

const now = () => Date.now();

function sampleLines(): string {
  const t = now();
  return [
    `room_climate,building=hq,room=lab temperature=21.4,humidity=48.2 ${t - 20_000}`,
    `room_climate,building=hq,room=lab temperature=21.6,humidity=47.9 ${t - 10_000}`,
    `room_climate,building=hq,room=office temperature=23.1,humidity=41.0 ${t - 20_000}`,
    `room_climate,building=hq,room=office temperature=23.0,humidity=41.3 ${t - 10_000}`,
  ].join("\n");
}

function sampleLogs(): string {
  const t = new Date(now()).toISOString();
  return [
    { timestamp: t, level: "info", service: "api", message: "GET /api/users 200 12ms" },
    { timestamp: t, level: "error", service: "api", message: "POST /api/orders 500: db timeout" },
    { timestamp: t, level: "warn", service: "worker", message: "queue depth 1200 above threshold" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
}

const CONTENT_TYPES = {
  ndjson: "application/x-ndjson",
  json: "application/json",
  text: "text/plain",
} as const;

// Kept across page changes.
const lines = signal("");
const precision = signal<Precision>("ms");
const logBody = signal("");
const logTable = signal("ingested_logs");
const pipeline = signal<string | null>("greptime_identity");
const format = signal<keyof typeof CONTENT_TYPES>("ndjson");

export function IngestPage() {
  const tab = signal<"influx" | "logs">("influx");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const done = signal<string | null>(null);
  const pipelines = signal<string[]>(BUILTIN_PIPELINES);

  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() =>
      listPipelines(c)
        .then((ps) => pipelines.set([...BUILTIN_PIPELINES, ...ps.map((p) => p.name).filter((n) => !BUILTIN_PIPELINES.includes(n))]))
        .catch(() => {}),
    );
  });

  const loadFile = async (into: (s: string) => void) => {
    try {
      const [f] = await Picker.pickFiles({ multiple: false, maxSize: 16 * 1024 * 1024 });
      if (!f) return;
      if (f.status !== "read" || !f.file) return toast("File too large", "error", `${f.name}: ${Math.round(f.size / 1024 / 1024)} MB, the limit is 16 MB`);
      into(await f.file.text());
      toast(`Loaded ${f.name}`, "success");
    } catch (e) {
      toast("Could not open the file", "error", errorMessage(e));
    }
  };

  const writeInflux = async () => {
    const body = lines().trim();
    if (!body) return;
    busy.set(true);
    error.set(null);
    done.set(null);
    try {
      await influxWrite(connection(), body, precision());
      const n = body.split("\n").filter((l) => l.trim() && !l.startsWith("#")).length;
      done.set(`Wrote ${n} ${n === 1 ? "line" : "lines"} to ${connection().database}`);
      toast("Data written", "success", `${n} lines of line protocol`);
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  const writeLogs = async () => {
    const body = logBody().trim();
    if (!body || !logTable().trim() || !pipeline()) return;
    busy.set(true);
    error.set(null);
    done.set(null);
    try {
      const n = await ingestLogs(connection(), logTable().trim(), pipeline()!, body, CONTENT_TYPES[format()]);
      done.set(`Wrote ${n} rows to ${connection().database}.${logTable().trim()} through ${pipeline()}`);
      toast("Logs written", "success", `${n} rows`);
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  const result = () => (
    <View style={{ gap: 8 }}>
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {done() ? (
        <View class="flex-row items-center rounded-md border border-success/40 bg-success/10 px-3 py-2" style={{ gap: 8 }} testID="ingest-done">
          <Icon name="check" size={16} color="success" />
          <Text class="text-sm text-foreground" style={{ flex: 1 }}>
            {done()!}
          </Text>
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <TabBar
        value={tab()}
        tabs={[
          { value: "influx", label: "InfluxDB line protocol", icon: "metrics" },
          { value: "logs", label: "Logs through a pipeline", icon: "logs" },
        ]}
        onChange={(t) => {
          tab.set(t);
          error.set(null);
          done.set(null);
        }}
        testID="ingest-tab"
      />
      {tab() === "influx" ? (
        <Card style={{ flex: 1, gap: 12 }}>
          <View class="flex-row items-center" style={{ gap: 10 }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text class="text-sm font-medium text-foreground">Write metrics as InfluxDB line protocol</Text>
              <Text class="text-xs text-muted-foreground">
                {`measurement,tag=value field=1.0 <timestamp> — each measurement becomes a table in ${connection().database}, tags its primary key.`}
              </Text>
            </View>
            <Text class="text-xs text-muted-foreground">Timestamp precision</Text>
            <Segmented
              value={precision()}
              options={(["s", "ms", "us", "ns"] as Precision[]).map((p) => ({ value: p, label: p }))}
              onChange={(v) => precision.set(v)}
              testID="precision"
            />
          </View>
          <TextArea value={lines()} onChange={(v) => lines.set(v)} placeholder="cpu,host=web-1 usage=42.5 1764230400000" flex testID="influx-lines" />
          {result()}
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Button
              label="Insert sample"
              icon="code"
              variant="ghost"
              onPress={() => {
                lines.set(sampleLines());
                precision.set("ms");
              }}
              testID="influx-sample"
            />
            <Button label="Load file…" icon="download" variant="ghost" onPress={() => void loadFile((s) => lines.set(s))} />
            <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>{`${lines().split("\n").filter((l) => l.trim()).length} lines`}</Text>
            {done() ? <Button label="Query it" icon="query" variant="outline" onPress={() => openInQuery(`SHOW TABLES;`)} /> : null}
            <Button label="Write" icon="ingest" variant="primary" busy={busy()} disabled={!lines().trim()} onPress={() => void writeInflux()} testID="influx-write" />
          </View>
        </Card>
      ) : (
        <Card style={{ flex: 1, gap: 12 }}>
          <View style={{ gap: 2 }}>
            <Text class="text-sm font-medium text-foreground">Write logs through a pipeline</Text>
            <Text class="text-xs text-muted-foreground">
              The pipeline parses each record into columns. greptime_identity keeps the JSON keys as they are; build your own in Pipelines.
            </Text>
          </View>
          <View class="flex-row items-end" style={{ gap: 10 }}>
            <TextField label="Table" value={logTable()} onChange={(v) => logTable.set(v)} width={220} mono testID="logs-table" />
            <Dropdown label="Pipeline" value={pipeline()} items={pipelines().map((p) => ({ value: p, title: p, group: BUILTIN_PIPELINES.includes(p) ? "Built-in" : "Yours" }))} onChange={(v) => pipeline.set(v)} width={240} testID="logs-pipeline" />
            <View style={{ gap: 5 }}>
              <Text class="text-xs font-medium text-muted-foreground">Format</Text>
              <Segmented
                value={format()}
                options={[
                  { value: "ndjson", label: "NDJSON" },
                  { value: "json", label: "JSON array" },
                  { value: "text", label: "Plain text" },
                ]}
                onChange={(v) => format.set(v)}
                testID="logs-format"
              />
            </View>
            <View style={{ flex: 1 }} />
            {pipeline() ? <Badge label={pipeline()!} tone="primary" mono /> : null}
          </View>
          <TextArea value={logBody()} onChange={(v) => logBody.set(v)} placeholder='{"timestamp": "2026-01-01T00:00:00Z", "level": "info", "message": "hello"}' flex testID="logs-body" />
          {result()}
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Button
              label="Insert sample"
              icon="code"
              variant="ghost"
              onPress={() => {
                logBody.set(sampleLogs());
                format.set("ndjson");
                pipeline.set("greptime_identity");
              }}
              testID="logs-sample"
            />
            <Button label="Load file…" icon="download" variant="ghost" onPress={() => void loadFile((s) => logBody.set(s))} />
            <View style={{ flex: 1 }} />
            {done() ? <Button label="Query it" icon="query" variant="outline" onPress={() => openInQuery(`SELECT * FROM "${logTable().trim()}" LIMIT 100;`)} testID="logs-query-it" /> : null}
            <Button label="Write" icon="ingest" variant="primary" busy={busy()} disabled={!logBody().trim() || !pipeline()} onPress={() => void writeLogs()} testID="logs-write" />
          </View>
        </Card>
      )}
    </View>
  );
}
